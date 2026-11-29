"""Loopback peer for the optional Binance CMS client. It has no external connection."""
import base64
import hashlib
import hmac
import importlib.util
import json
import socket
import threading
import sys
from urllib.parse import parse_qsl, urlsplit


def client_frame(stream):
    header = stream.read(2)
    if len(header) != 2:
        raise AssertionError("Missing local client frame")
    op, size = header[0] & 15, header[1] & 127
    assert header[1] & 128
    if size == 126:
        size = int.from_bytes(stream.read(2), "big")
    assert size < 1024
    mask, payload = stream.read(4), stream.read(size)
    return op, bytes(b ^ mask[i % 4] for i, b in enumerate(payload))


def server_frame(sock, opcode, payload):
    if len(payload) > 125:
        header = bytes([128 + opcode, 126]) + len(payload).to_bytes(2, "big")
    else:
        header = bytes([128 + opcode, len(payload)])
    sock.sendall(header + payload)


def serve(listener, failures):
    try:
        sock, _ = listener.accept()
        with sock, sock.makefile("rb") as stream:
            sock.settimeout(4)
            path = stream.readline().split()[1].decode()
            headers = {}
            while True:
                line = stream.readline()
                if line == b"\r\n":
                    break
                key, value = line.decode().split(":", 1)
                headers[key.lower()] = value.strip()
            assert headers["x-mbx-apikey"] == "local-public"
            query, signature = urlsplit(path).query.rsplit("&signature=", 1)
            assert [k for k, v in parse_qsl(query)] == ["random", "recvWindow", "timestamp"]
            assert signature == hmac.new(b"local-signer", query.encode(), hashlib.sha256).hexdigest()
            accept = base64.b64encode(hashlib.sha1((headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest())
            sock.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
            op, payload = client_frame(stream)
            assert op == 1 and json.loads(payload) == {"command": "SUBSCRIBE", "value": "com_announcement_en"}
            server_frame(sock, 1, b'{"type":"COMMAND","subType":"SUBSCRIBE","code":"00000000","data":"SUCCESS"}')
            assert client_frame(stream) == (9, b"")
            server_frame(sock, 10, b"")
            body = {"title": "A fixture", "catalogName": "Exchange", "catalogId": 9, "publishDate": 1000, "body": "excluded"}
            server_frame(sock, 1, json.dumps({"topic":"com_announcement_en", "type":"DATA", "data":json.dumps(body)}).encode())
            server_frame(sock, 8, bytes([3, 232]))
    except Exception as error:
        failures.append(error)


spec = importlib.util.spec_from_file_location("news_bridge", sys.argv[1])
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
websocket_module = bridge.websocket_module()
with socket.socket() as listener:
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(4)
    port = listener.getsockname()[1]
    errors, records = [], []
    server = threading.Thread(target=serve, args=(listener, errors), daemon=True)
    server.start()

    def local_connect(url, **kwargs):
        parts = urlsplit(url)
        assert (parts.scheme, parts.hostname, parts.path) == ("wss", "api.binance.com", "/sapi/wss")
        assert kwargs["redirect_limit"] == 0
        return websocket_module.create_connection("ws://127.0.0.1:" + str(port) + parts.path + "?" + parts.query,
                                                  http_no_proxy=["127.0.0.1"], **kwargs)

    try:
        bridge.stream({"key":"local-public", "secret":"local-signer"}, websocket_module, local_connect, records.append)
        raise AssertionError("Expected stream termination")
    except bridge.StreamFailure as error:
        assert error.args[0] == "SOURCE_UNAVAILABLE"
    server.join(timeout=5)
    if errors:
        raise errors[0]
    assert [e["type"] for e in records] == ["ready", "heartbeat", "announcement"]
    assert "body" not in records[-1] and records[-1]["catalogId"] == 9
print("local CMS handshake, topic, ping and data verified")
