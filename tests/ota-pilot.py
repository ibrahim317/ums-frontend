"""Test the latest build 23 pilot with a fresh debug APK on a disposable emulator."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import subprocess
import tempfile
import time
import urllib.request
import xml.etree.ElementTree as ET


APP = "com.ums.studentportal.debug"
ACTIVITY = f"{APP}/com.ums.studentportal.MainActivity"
FEED = "https://ums-updates.iaboelsoud.com/v1/pilot/23/"
ORIGINAL = "أدخل بيانات نظام UMS الخاص بك"
UPDATED = "استخدم حساب UMS الجامعي لتسجيل الدخول"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("serial", help="e.g. emulator-5584")
    args = parser.parse_args()
    if not args.serial.startswith("emulator-"):
        parser.error("Use a disposable emulator")

    def adb(*cmd):
        return subprocess.check_output(["adb", "-s", args.serial, *cmd])

    def state():
        data = adb("shell", "run-as", APP, "cat", "shared_prefs/webUpdates.xml")
        return {e.get("name"): e.get("value", e.text) for e in ET.fromstring(data)}

    def screen(label, expected):
        # Activity launch can finish before the WebView exposes its accessibility tree.
        deadline = time.monotonic() + 20
        while True:
            adb("shell", "uiautomator", "dump", "/data/local/tmp/sgp-pilot.xml")
            tree = ET.fromstring(adb("shell", "cat", "/data/local/tmp/sgp-pilot.xml"))
            text = " ".join(node.get("text", "") for node in tree.iter())
            if "يتوفر إصدار جديد" in text:
                raise RuntimeError(f"Unexpected update modal: {label}")
            if expected in text:
                break
            if time.monotonic() >= deadline:
                raise RuntimeError(f"Unexpected screen: {label}")
        (out / f"{label}.png").write_bytes(adb("exec-out", "screencap", "-p"))
        print(label, expected)

    if adb("shell", "getprop", "ro.kernel.qemu").strip() != b"1":
        parser.error("Expected an Android emulator")
    if adb("shell", "run-as", APP, "find", ".", "-name", "webUpdates.xml").strip():
        parser.error("Use a fresh debug installation")
    out = Path(__file__).resolve().parents[1] / "build" / "ota-pilot"
    out.mkdir(parents=True, exist_ok=True)
    with urllib.request.urlopen("https://ums-updates.iaboelsoud.com/healthz", timeout=15) as response:
        if response.status != 204:
            raise RuntimeError("Update service unavailable")
    with urllib.request.urlopen(FEED + "latest.json", timeout=15) as response:
        envelope = json.load(response)
    payload = base64.b64decode(envelope["payload"], validate=True)
    public_key = Path(__file__).resolve().parents[1] / "android/app/pilot-public.der"
    with tempfile.TemporaryDirectory() as tmp:
        signature = Path(tmp) / "pilot.sig"
        signature.write_bytes(base64.b64decode(envelope["signature"], validate=True))
        subprocess.run(["openssl", "dgst", "-sha256", "-keyform", "DER", "-verify", public_key,
                        "-signature", signature], input=payload, check=True)
    manifest = json.loads(payload)
    if manifest["expires"] <= time.time():
        parser.error("Pilot manifest expired")
    if manifest["sequence"] < 2 or manifest["channel"] != "pilot" or manifest["build"] != 23 or manifest["rollout"] != 100:
        parser.error("Expected a full build 23 pilot rollout")
    digest = manifest["bundle"]
    if digest == "builtin":
        parser.error("Pilot is using the built-in assets")
    with urllib.request.urlopen(FEED + digest + ".zip", timeout=20) as response:
        if hashlib.sha256(response.read()).hexdigest() != digest:
            raise RuntimeError("Unexpected ZIP digest")
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    initial = ORIGINAL if manifest["sequence"] == 2 else "تسجيل الدخول"
    screen("before", initial)
    deadline = time.monotonic() + 30
    while state().get("pending") != digest:
        if time.monotonic() >= deadline:
            raise RuntimeError("Android did not stage the signed bundle within 30 seconds")
        time.sleep(1)
    adb("shell", "input", "keyevent", "KEYCODE_HOME")
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    screen("resume", initial)
    if state().get("pending") != digest or state().get("active") == digest:
        raise RuntimeError("The app changed bundles before a cold start")
    adb("shell", "am", "force-stop", APP)
    adb("shell", "am", "start", "-W", "-n", ACTIVITY)
    screen("after", UPDATED if manifest["sequence"] == 2 else "تسجيل الدخول")
    info = state()
    if info.get("active") != digest or "pending" in info or info.get("trial") == "true":
        raise RuntimeError("Trial bundle was not confirmed")
    print("Active:", digest, "Screenshots:", out)


if __name__ == "__main__":
    main()
