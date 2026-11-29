"""Read the Binance CMS announcement topic. Credentials are accepted once on stdin."""
import hashlib
import hmac
import json
import logging
import secrets
import sys
import time
from urllib.parse import urlencode

ENDPOINT = "wss://api.binance.com/sapi/wss"
TOPIC = "com_announcement_en"
PING_INTERVAL = 25


class StreamFailure(Exception):
    pass


def emit(message):
    print(json.dumps(message, ensure_ascii=True, separators=(",", ":")), flush=True)


def signed_url(secret, nonce, timestamp):
    # The official CMS connector signs these three alphabetically sorted fields
    # on each connection and subscribes to its topic in a separate command.
    query = urlencode({"random": nonce, "recvWindow": 30000, "timestamp": timestamp})
    signature = hmac.new(secret.encode(), query.encode("ascii"), hashlib.sha256).hexdigest()
    return ENDPOINT + "?" + query + "&signature=" + signature


def websocket_module():
    try:
        import websocket
        if not hasattr(websocket, "create_connection") or not hasattr(websocket, "ABNF"):
            raise ImportError()
        return websocket
    except ImportError:
        raise StreamFailure("RUNTIME_UNAVAILABLE") from None


def stream(settings, module, connect=None, output=emit):
    connect = connect or module.create_connection
    url = signed_url(settings["secret"], secrets.token_hex(16), int(time.time() * 1000))
    try:
        ws = connect(url, header=["X-MBX-APIKEY: " + settings["key"]], timeout=10, redirect_limit=0,
                     enable_multithread=True, suppress_origin=True)
    except module.WebSocketBadStatusException as error:
        code = getattr(error, "status_code", 0)
        raise StreamFailure("RATE_LIMITED" if code in (418, 429) else
                            "PERMISSION_DENIED" if code in (401, 403, 451) else "SOURCE_UNAVAILABLE") from None
    try:
        if ws.getstatus() != 101:
            raise StreamFailure("PERMISSION_DENIED")
        ws.settimeout(1)
        ws.send(json.dumps({"command": "SUBSCRIBE", "value": TOPIC}))
        ready = False
        opened = time.monotonic()
        next_ping, last_pong = opened, opened
        while True:
            current = time.monotonic()
            if (not ready and current - opened > 12) or current - last_pong > 55:
                raise StreamFailure("SOURCE_UNAVAILABLE")
            if current >= next_ping:
                ws.ping(b"")
                next_ping = current + PING_INTERVAL
            try:
                opcode, payload = ws.recv_data(control_frame=True)
            except module.WebSocketTimeoutException:
                continue
            if opcode == module.ABNF.OPCODE_CLOSE:
                raise StreamFailure("SOURCE_UNAVAILABLE")
            if opcode == module.ABNF.OPCODE_PONG:
                last_pong = time.monotonic()
                if ready:
                    output({"type": "heartbeat"})
                continue
            if opcode == module.ABNF.OPCODE_PING:
                continue  # websocket-client has already sent the protocol PONG.
            if opcode != module.ABNF.OPCODE_TEXT or len(payload) > 1024 * 1024:
                raise StreamFailure("CONTRACT_CHANGED")
            message = json.loads(payload)
            if not isinstance(message, dict):
                raise StreamFailure("CONTRACT_CHANGED")
            if message.get("type") == "COMMAND":
                if (message.get("subType"), message.get("code"), message.get("data")) != ("SUBSCRIBE", "00000000", "SUCCESS"):
                    raise StreamFailure("PERMISSION_DENIED")
                if not ready:
                    ready = True
                    output({"type": "ready"})
                continue
            if not ready or message.get("type") != "DATA" or message.get("topic") != TOPIC:
                raise StreamFailure("CONTRACT_CHANGED")
            row = json.loads(message["data"]) if isinstance(message.get("data"), str) else message.get("data")
            if not isinstance(row, dict):
                raise StreamFailure("CONTRACT_CHANGED")
            title, category = row.get("title"), row.get("catalogName")
            identifier, published = row.get("catalogId"), row.get("publishDate")
            if (not isinstance(title, str) or not title.strip() or len(title) > 8192 or
                    not isinstance(category, str) or not 1 <= len(category) <= 512 or
                    type(identifier) is not int or not 0 <= identifier <= 2**53 - 1 or
                    type(published) is not int or not 0 < published <= 2**53 - 1):
                raise StreamFailure("CONTRACT_CHANGED")
            output({"type": "announcement", "title": title, "catalogName": category, "catalogId": identifier, "publishDate": published})
    finally:
        ws.close(timeout=1)


def main():
    logging.getLogger("websocket").disabled = True
    try:
        module = websocket_module()
        if sys.argv[1:] == ["--check"]:
            emit({"type": "runtime", "ready": True, "package": "websocket-client", "version": module.__version__})
            return
        if sys.argv[1:]:
            raise StreamFailure("CONTRACT_CHANGED")
        settings = json.loads(sys.stdin.buffer.readline(20000))
        if not isinstance(settings, dict) or not all(isinstance(settings.get(k), str) and
                0 < len(settings[k]) <= 8192 and all(33 <= ord(c) <= 126 for c in settings[k]) for k in ("key", "secret")):
            raise StreamFailure("MISSING_CONFIGURATION")
        stream(settings, module)
    except StreamFailure as error:
        emit({"type": "error", "code": error.args[0]})
    except (ValueError, TypeError, KeyError, UnicodeError):
        emit({"type": "error", "code": "CONTRACT_CHANGED"})
    except Exception:
        # Library exceptions can contain the signed URL, credentials or a remote response.
        emit({"type": "error", "code": "SOURCE_UNAVAILABLE"})


if __name__ == "__main__":
    main()
