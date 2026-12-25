#!/usr/bin/env python3
"""Evaluate JavaScript in the app's WKWebView on the iOS simulator (debug builds only).
Talks straight to the simulator's Web Inspector socket (the same channel Safari's Develop menu
uses): binary-plist RPC messages, each with a 4-byte length in front. The iOS twin of cdp.py.
Usage: WK_BUNDLE=<bundle id> wk.py <js expression>   (prints the JSON result; promises awaited)
WK_DEBUG=1 prints the traffic to stderr."""
import glob
import json
import os
import plistlib
import signal
import socket
import struct
import subprocess
import sys
import time
import uuid

BUNDLE = os.environ.get("WK_BUNDLE", "")
DEBUG = os.environ.get("WK_DEBUG") == "1"
LIMIT = int(os.environ.get("WK_LIMIT", "200"))


def log(*a):
    if DEBUG:
        print("[wk]", *a, file=sys.stderr, flush=True)


def give_up(*_):
    print(f"EXCEPTION no answer within {LIMIT} s")
    sys.exit(0)


signal.signal(signal.SIGALRM, give_up)
signal.alarm(LIMIT)


def socket_paths():
    found = []
    p = os.environ.get("WK_SOCKET")
    if p:
        found.append(p)
    try:
        out = subprocess.run(["lsof", "-aUc", "launchd_sim"], capture_output=True, text=True, timeout=10).stdout
        for line in out.splitlines():
            if "webinspectord_sim.socket" in line:
                found.append(line.split()[-1])
    except Exception as e:
        log("lsof:", e)
    found += glob.glob("/private/tmp/com.apple.launchd.*/com.apple.webinspectord_sim.socket")
    found += glob.glob("/private/var/tmp/com.apple.launchd.*/com.apple.webinspectord_sim.socket")
    out = []
    for f in found:
        if f not in out and os.path.exists(f):
            out.append(f)
    return out


paths = socket_paths()
if not paths:
    print("EXCEPTION no simulator web inspector socket")
    sys.exit(0)
log("sockets", paths)
s = None
CONN = str(uuid.uuid4()).upper()
SENDER = str(uuid.uuid4()).upper()


apps, pages, app_id, page_id = {}, {}, None, None


def note(sel, arg):
    if sel in ("_rpc_reportConnectedApplicationList:",):
        apps.update(arg.get("WIRApplicationDictionaryKey", {}))
    elif sel == "_rpc_applicationConnected:":
        apps[arg.get("WIRApplicationIdentifierKey")] = arg
    elif sel == "_rpc_applicationSentListing:":
        for pid, p in arg.get("WIRListingKey", {}).items():
            p["_app"] = arg.get("WIRApplicationIdentifierKey")
            pages[pid] = p


def send(selector, args=None):
    args = dict(args or {})
    args["WIRConnectionIdentifierKey"] = CONN
    data = plistlib.dumps({"__selector": selector, "__argument": args}, fmt=plistlib.FMT_BINARY)
    s.sendall(struct.pack(">I", len(data)) + data)
    log("->", selector, {k: v for k, v in args.items() if k != "WIRSocketDataKey"})


buf = b""


def recv(timeout):
    global buf
    s.settimeout(timeout)
    while len(buf) < 4 or len(buf) < 4 + struct.unpack(">I", buf[:4])[0]:
        chunk = s.recv(65536)
        if not chunk:
            raise EOFError("socket closed")
        buf += chunk
    n = struct.unpack(">I", buf[:4])[0]
    msg, buf = plistlib.loads(buf[4:4 + n]), buf[4 + n:]
    return msg.get("__selector"), msg.get("__argument", {})


def hello():
    send("_rpc_reportIdentifier:")
    send("_rpc_getConnectedApplications:")


first = None
for attempt in range(3):
    for pth in paths:
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(pth)
            buf = b""
            hello()
            for _ in range(3):  # the daemon may still be starting: say hello again
                try:
                    first = recv(3)
                    break
                except (socket.timeout, TimeoutError):
                    hello()
            if first:
                log("using", pth)
                break
            s.close()
        except Exception as e:
            log("socket", pth, e)
    if first:
        break
    time.sleep(3)
if not first:
    print("EXCEPTION the web inspector did not answer")
    sys.exit(0)
log("<-", first[0])
note(*first)

# Find the app (and the WebContent proxies that host its pages), then ask each for its pages.
asked = set()
end = time.time() + 30
last_ask = time.time()
while time.time() < end and page_id is None:
    if not any(a.get("WIRApplicationBundleIdentifierKey") == BUNDLE for a in apps.values()) and time.time() - last_ask > 4:
        send("_rpc_getConnectedApplications:")  # the app registers once its page is inspectable
        last_ask = time.time()
    try:
        sel, arg = recv(1.5)
        log("<-", sel, str({k: v for k, v in arg.items() if k != "WIRMessageDataKey"})[:400])
        note(sel, arg)
    except (socket.timeout, TimeoutError):
        pass
    mine = [k for k, a in apps.items() if a.get("WIRApplicationBundleIdentifierKey") == BUNDLE]
    hosted = [k for k, a in apps.items() if a.get("WIRHostApplicationIdentifierKey") in mine]
    for k in mine + hosted:
        if k not in asked:
            asked.add(k)
            send("_rpc_forwardGetListing:", {"WIRApplicationIdentifierKey": k})
    web = [(pid, p) for pid, p in pages.items()
           if p.get("WIRTypeKey") in ("WIRTypeWeb", "WIRTypeWebPage", "WIRTypePage")]
    tauri = [w for w in web if str(w[1].get("WIRURLKey", "")).startswith(("tauri://", "http://tauri.localhost"))]
    if tauri or web:
        page_key, page = (tauri or web)[0]
        page_id = page.get("WIRPageIdentifierKey", page_key)  # an integer; the daemon wants it as given
        app_id = page["_app"]
if page_id is None:
    print("EXCEPTION no inspectable page for " + BUNDLE + " (apps: " +
          ", ".join(f"{a.get('WIRApplicationBundleIdentifierKey')}" for a in apps.values()) + ")")
    sys.exit(0)
log("page", page_id, page.get("WIRURLKey"), "app", app_id)

send("_rpc_forwardSocketSetup:", {"WIRApplicationIdentifierKey": app_id, "WIRPageIdentifierKey": page_id,
                                  "WIRSenderKey": SENDER, "WIRMessageDataTypeChunkSupportedKey": 0,
                                  "WIRAutomaticallyPause": False})


def send_page(obj):
    send("_rpc_forwardSocketData:", {"WIRApplicationIdentifierKey": app_id, "WIRPageIdentifierKey": page_id,
                                     "WIRSessionIdentifierKey": SENDER, "WIRSenderKey": SENDER,
                                     "WIRSocketDataKey": json.dumps(obj).encode()})


def page_msgs(timeout):
    """Yields the page's protocol messages (JSON) as they arrive."""
    while True:
        sel, arg = recv(timeout)
        if sel == "_rpc_applicationSentData:":
            m = json.loads(arg["WIRMessageDataKey"])
            log("<page", str(m)[:300])
            yield m
        else:
            log("<-", sel)
            note(sel, arg)


target, paused = None, False
end = time.time() + 10
while time.time() < end and not target:
    try:
        for m in page_msgs(2):
            if m.get("method") == "Target.targetCreated":
                info = m["params"]["targetInfo"]
                if info.get("type", "page") in ("page", "web-page"):
                    target, paused = info["targetId"], info.get("isPaused", False)
                    break
            if time.time() > end:
                break
    except (socket.timeout, TimeoutError):
        pass
log("target", target, "paused", paused)

seq = [0]


def call(method, params=None):
    seq[0] += 1
    inner = {"id": seq[0], "method": method, "params": params or {}}
    if target:
        seq[0] += 1
        send_page({"id": seq[0], "method": "Target.sendMessageToTarget",
                   "params": {"targetId": target, "message": json.dumps(inner)}})
    else:
        send_page(inner)
    for m in page_msgs(LIMIT):
        if m.get("method") == "Target.dispatchMessageFromTarget":
            m = json.loads(m["params"]["message"])
        if m.get("id") == inner["id"]:
            return m


if paused:
    seq[0] += 1
    send_page({"id": seq[0], "method": "Target.resume", "params": {"targetId": target}})

expr = sys.argv[1]
r = call("Runtime.evaluate", {"expression": f"Promise.resolve(({expr}))", "objectGroup": "wk"})
res = r.get("result", {})
if r.get("error") or res.get("wasThrown"):
    print("EXCEPTION", json.dumps(r.get("error") or res.get("result"))[:800])
    sys.exit(0)
oid = res.get("result", {}).get("objectId")
if not oid:
    print(json.dumps(res.get("result", {}).get("value")))
    sys.exit(0)
r = call("Runtime.awaitPromise", {"promiseObjectId": oid, "returnByValue": True})
res = r.get("result", {})
if r.get("error") or res.get("wasThrown"):
    print("EXCEPTION", json.dumps(r.get("error") or res.get("result"))[:800])
else:
    print(json.dumps(res.get("result", {}).get("value")))
