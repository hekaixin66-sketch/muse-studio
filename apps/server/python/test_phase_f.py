"""Offline sidecar tests. Also exercise native protobuf framing when provisioned."""
import concurrent.futures
import json
import queue
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import muse_bridge as bridge


class AuthError(Exception):
    pass


class FakeGateway:
    def __init__(self):
        self.stream = 1
        self.ws = SimpleNamespace(closed=False)
        self.sent = queue.Queue()
        self.inbound = queue.Queue()

    def _read_frame(self, deadline):
        try:
            frame = self.inbound.get(timeout=min(0.05, max(0, deadline - time.monotonic())))
        except queue.Empty:
            raise TimeoutError() from None
        if isinstance(frame, Exception):
            raise frame
        return frame

    def _open(self, method, **kwargs):
        sid = self.stream
        self.stream += 1
        self.sent.put((sid, method))
        if method == "chat.stream":
            raise AuthError()
        return sid

    def _exchange(self, method):
        sid = self._open(method)
        frame = self._read_frame(deadline=time.monotonic() + 3)
        assert frame.stream_id == sid
        return frame.payload

    def call_json(self, method, **kwargs):
        return self._exchange(method)

    def download_file(self, ref):
        return self._exchange("media.raw")

    def close(self):
        self.ws.closed = True


class GatewayTests(unittest.TestCase):
    params = {"accountId": "a", "cookies": "test", "vmId": "vm"}

    def tearDown(self):
        bridge._close_all()

    def test_concurrency_and_reader_failure(self):
        gw = FakeGateway()
        with patch.object(bridge, "_open_gateway", return_value=gw) as opened, \
                concurrent.futures.ThreadPoolExecutor(4) as workers:
            payloads = {
                "sessions.list": {"sessions": [{"session_id": "s"}]},
                "chat.history": {"chat_events": [{"seq": 15}]},
                "egress.approvals": {"pending": [{"approval_id": "ok"}]},
                "media.raw": b"image",
            }
            futures = [workers.submit(bridge._handle_rpc, method, dict(self.params, path="f.png"))
                       for method in ("sessions.list", "chat.history", "approvals.list", "media.fetch")]
            # All four sends must finish before a single reply is released.
            sent = [gw.sent.get(timeout=2) for _ in futures]
            self.assertEqual([sid for sid, _ in sent], [1, 2, 3, 4])
            opened.assert_called_once_with("test", "a", "vm")
            gw.inbound.put(SimpleNamespace(stream_id=999))
            for sid, method in reversed(sent):
                gw.inbound.put(SimpleNamespace(stream_id=sid, payload=payloads[method]))
            self.assertEqual(futures[0].result()["sessions"][0]["sessionId"], "s")
            self.assertEqual(futures[1].result()["maxSeq"], 15)
            self.assertEqual(futures[2].result()["approvals"][0]["id"], "ok")
            self.assertEqual(futures[3].result()["size"], 5)
            channel = next(iter(bridge._GW_POOL.values()))
            self.assertFalse(channel.waiters)
            self.assertGreater(channel.last_used, channel.created)
            channel.last_used -= 800
            self.assertFalse(channel.expired())
            channel.last_used -= 101
            self.assertTrue(channel.expired())
            channel.last_used = time.monotonic()
            channel.created -= 2701
            self.assertTrue(channel.expired())
            channel.created = time.monotonic()

            tasks = [workers.submit(gw.call_json, "read") for _ in range(2)]
            for _ in tasks:
                gw.sent.get(timeout=2)
            gw.inbound.put(ConnectionError("offline"))
            for task in tasks:
                with self.assertRaises(ConnectionError):
                    task.result(timeout=2)
            channel.reader.join(1)
            self.assertFalse(channel.reader.is_alive())
            self.assertFalse(bridge._GW_POOL)
            self.assertTrue(gw.ws.closed)

    def test_single_shot(self):
        gw = FakeGateway()
        with patch.object(bridge, "_open_gateway", return_value=gw) as opened:
            with self.assertRaises(AuthError):
                bridge._handle_rpc("chat.send", dict(self.params, nodeId="node", text="task"))
            self.assertEqual(gw.sent.qsize(), 1)
            self.assertEqual(opened.call_count, 1)

    def test_read_auth_recovery_and_pool_eviction(self):
        key = ("a", bridge._cookie_hash("test"))
        bridge._TOKEN_CACHE[key] = ("token", time.monotonic() + 600)
        first, second, third = FakeGateway(), FakeGateway(), FakeGateway()
        error = RuntimeError("unauthorized")
        error.status = 401
        def reject(*args, **kwargs):
            raise error

        first.call_json = reject
        second.call_json = third.call_json = lambda *a, **kw: {"sessions": []}
        with patch.object(bridge, "_open_gateway", side_effect=[first, second, third]) as opened:
            bridge._handle_rpc("sessions.list", self.params)
            self.assertNotIn(key, bridge._TOKEN_CACHE)
            self.assertTrue(first.ws.closed)
            opened.assert_called_with("test", "a", None)
            channel = bridge._GW_POOL[key]
            channel.last_used -= 901
            bridge._handle_rpc("sessions.list", self.params)
            self.assertEqual(opened.call_count, 3)
            self.assertFalse(channel.reader.is_alive())
            self.assertTrue(second.ws.closed)

    def test_token_cache(self):
        key = ("a", bridge._cookie_hash("cookie"))
        with patch.object(bridge, "_gateway_module") as module, \
                patch.object(bridge, "_enable_chunked_noise_send", side_effect=lambda gw: gw):
            gateway = module.return_value
            gateway.fetch_access_token.side_effect = ["t1", "t2", "t3", "t4"]
            bridge._open_gateway("cookie", "a", "vm")
            bridge._open_gateway("cookie", "a", "vm")
            self.assertEqual(gateway.fetch_access_token.call_count, 1)
            self.assertAlmostEqual(bridge._TOKEN_CACHE[key][1] - time.monotonic(), 600, delta=2)
            gateway.Gateway.side_effect = [AuthError("401"), FakeGateway()]
            bridge._open_gateway("cookie", "a", "expired")
            gateway.Gateway.assert_called_with("cookie", vm_id=None, access_token="t2")
            gateway.Gateway.side_effect = None
            bridge._TOKEN_CACHE[key] = ("expired", 0)
            bridge._open_gateway("cookie", "a", "vm")
            self.assertEqual(bridge._TOKEN_CACHE[key][0], "t3")
            bridge._open_gateway("changed", "a", "vm")
            self.assertEqual(gateway.fetch_access_token.call_count, 4)
            bridge._close_account("a")
            self.assertFalse(bridge._TOKEN_CACHE)

    def test_native_exchange(self):
        try:
            native = bridge._gateway_module()
        except ModuleNotFoundError:
            self.skipTest("muse-cli is optional for the offline fake tests")
        gw = native.Gateway.__new__(native.Gateway)
        gw.stream = 1
        gw._send_lock = threading.Lock()
        inbound = queue.Queue()
        sent = []

        def send(data, timeout):
            chunk = native.NoiseTransportFrame.FromString(data)
            sent.append(chunk)
            if chunk.chunk_index + 1 != chunk.total_chunks:
                return
            request = native.ServiceRequest.FromString(b"".join(c.payload for c in sent))
            sid = native.ServiceFrame.FromString(request.payload).stream_id
            reply = native.ServiceFrame(stream_id=sid)
            reply.response.status = 200
            reply.response.body = json.dumps({"result": {"ok": True}}).encode()
            reply.response.end_body = True
            inbound.put(reply)

        def read(deadline):
            try:
                return inbound.get(timeout=0.05)
            except queue.Empty:
                raise TimeoutError() from None

        gw.ws = SimpleNamespace(send_bytes=send, close=lambda: None)
        gw.noise = SimpleNamespace(encrypt=bytes)
        gw._read_frame = read
        channel = bridge._Channel(("a", "hash"), bridge._enable_chunked_noise_send(gw))
        channel.reader.start()
        try:
            self.assertTrue(gw.call_json("fs.write", body={"text": "a" * 130000}, timeout=2)["ok"])
            self.assertEqual(len(sent), 3)
            self.assertTrue(all(len(c.payload) <= 60000 for c in sent))
        finally:
            channel.close()
        self.assertFalse(channel.reader.is_alive())


if __name__ == "__main__":
    unittest.main()
