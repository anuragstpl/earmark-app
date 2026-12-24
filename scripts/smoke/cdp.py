#!/usr/bin/env python3
"""Evaluate JavaScript in the app's WebView over Chrome DevTools (debug builds only).
Usage: cdp.py <js expression>   (prints the JSON result)"""
import json
import sys
import urllib.request

import websocket  # pip install websocket-client

pages = json.load(urllib.request.urlopen("http://127.0.0.1:9222/json"))
# The app's own page (an ad banner runs in a WebView of its own).
page = next((p for p in pages if p.get("type") == "page" and "tauri.localhost" in p.get("url", "")),
            next(p for p in pages if p.get("type") == "page"))
ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=60, suppress_origin=True)
ws.send(json.dumps({"id": 1, "method": "Runtime.evaluate", "params": {
    "expression": sys.argv[1], "awaitPromise": True, "returnByValue": True}}))
while True:
    msg = json.loads(ws.recv())
    if msg.get("id") == 1:
        res = msg.get("result", {})
        if "exceptionDetails" in res:
            print("EXCEPTION", json.dumps(res["exceptionDetails"])[:800])
        else:
            print(json.dumps(res.get("result", {}).get("value")))
        break
