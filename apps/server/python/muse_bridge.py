"""Persistent stdio NDJSON bridge wrapping muse-cli for Muse Fleet Manager.

Security & reliability invariants:
- No plaintext cookies, proxy credentials, or state are ever written to disk.
- Proxy isolation is fixed per child process via Node BridgePool startup env;
  os.environ is NEVER mutated at runtime.
- chat.send is strictly single-shot (zero hidden retry) to preserve Node-side
  delivery_uncertain & zero-duplicate-dispatch guarantees.
- Each pooled connection has one Noise reader and serialized envelope writes.
- Exits immediately on stdin EOF, closing all cached Gateways cleanly.
"""

from __future__ import annotations

import base64
import concurrent.futures
import contextlib
import hashlib
import json
import mimetypes
import os
import re
import queue
import struct
import sys
import threading
import time
import uuid
import weakref
from types import SimpleNamespace
from typing import Any

# Force UTF-8 on Windows stdio
try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)
except Exception:
    pass

GW_IDLE_TTL_SECONDS = 900.0
GW_MAX_AGE_SECONDS = 2700.0
CHUNK_SIZE = 512 * 1024
INLINE_SINGLE_MAX = 8 * 1024 * 1024
INLINE_TOTAL_MAX = 12 * 1024 * 1024
FILES_DIR = "workspace/user/files"
_HATCH_MARKER_RE = re.compile(r"\[\[?hatch_[a-zA-Z0-9_.:-]+\]?\]")

_STDOUT_LOCK = threading.Lock()
_POOL_LOCK = threading.Lock()
_OPEN_LOCKS = weakref.WeakValueDictionary()
_GW_POOL: dict[tuple[str, str], _Channel] = {}
_TOKEN_CACHE: dict[tuple[str, str], tuple[str, float]] = {}
_HTTP = None


def _emit(obj: dict[str, Any]) -> None:
    line = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    with _STDOUT_LOCK:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def _cookie_hash(cookies: str) -> str:
    return hashlib.sha256(cookies.encode("utf-8")).hexdigest()[:24]


def _gateway_closed(gw: Any) -> bool:
    ws = getattr(gw, "ws", None)
    return bool(getattr(ws, "closed", False) or getattr(gw, "closed", False))


def _classify_error(exc: Exception) -> tuple[str, str]:
    if isinstance(exc, (ModuleNotFoundError, ImportError)):
        return "PYTHON_DEPS_MISSING", "Python 协议依赖缺失，请先运行 pnpm setup:python 后重试"
    name = exc.__class__.__name__
    raw = str(exc) or name
    lower = raw.lower()
    status = getattr(exc, "status", None)

    # Distinguish real auth failure from transient VM restart/502/network errors.
    if name == "AuthError" or status in (401, 403):
        if any(k in lower for k in ("502", "503", "504", "unavailable", "retryable", "timed out", "timeout")):
            return "VM_UNAVAILABLE", "Meta Muse 个人 VM 正在启动或暂不可用，请稍后重试"
        if any(k in lower for k in ("401", "403", "expired", "refused", "auth/check", "hatch/token", "cookie")):
            return "AUTH_EXPIRED", "Muse 登录态已失效或 Cookie 被拒绝，请重新登录"
        return "AUTH_EXPIRED", "Muse 鉴权失败，请检查或刷新登录态"

    if name == "GatewayError":
        if status in (502, 503, 504) or "unavailable" in lower or "retryable" in lower:
            return "VM_UNAVAILABLE", "Meta Muse 个人 VM 休眠或重启中，请稍后重试"
        if status == 429:
            return "RATE_LIMITED", "Meta Muse 请求过于频繁，请稍后退避重试"
        return "GATEWAY_ERROR", f"Meta Muse 网关错误 (status={status})"

    if isinstance(exc, ConnectionError) or name in ("WebSocketClosed", "WebSocketError"):
        return "NETWORK_ERROR", "Meta Muse 网关连接已关闭"

    if isinstance(exc, TimeoutError) or "timeout" in lower or "timed out" in lower:
        return "TIMEOUT", "连接 Meta Muse 超时，请检查代理或网络"

    if any(k in lower for k in ("proxy", "could not resolve", "connection refused", "connect error", "ssl", "tls")):
        return "NETWORK_ERROR", "网络或代理连接失败，请检查代理配置"

    return "BRIDGE_ERROR", f"协议调用失败 ({name})"


def _enable_chunked_noise_send(gw: Any) -> Any:
    """Fragment outgoing ServiceRequest payloads into <=60 KiB NoiseTransportFrame chunks.

    muse-cli 0.3.34 reassembles chunked NoiseTransportFrames on receive but hardcodes
    total_chunks=1 on send, which hits Noise's 65535-byte single-message limit for any
    inline image/file or 512 KiB fs.write chunk.
    """
    from muse_cli.gateway import NoiseTransportFrame, ServiceRequest

    max_chunk = 60_000

    def _send_envelope(service_id: int, frame_bytes: bytes) -> None:
        outer = ServiceRequest(service=service_id, payload=frame_bytes).SerializeToString()
        chunk_id = struct.unpack("<q", os.urandom(8))[0]
        total = max(1, (len(outer) + max_chunk - 1) // max_chunk)
        with gw._send_lock:
            for idx in range(total):
                part = outer[idx * max_chunk : (idx + 1) * max_chunk]
                fr = NoiseTransportFrame(
                    chunk_id=chunk_id,
                    chunk_index=idx,
                    total_chunks=total,
                    payload=part,
                )
                gw.ws.send_bytes(bytes(gw.noise.encrypt(fr.SerializeToString())), timeout=20)

    gw._send_envelope = _send_envelope
    return gw


def _gateway_module():
    from curl_cffi import requests
    from muse_cli import gateway

    # Only replace this module's HTTP binding. Session uses thread-local curl
    # handles for connection reuse. Never retain Set-Cookie across accounts.
    global _HTTP
    with _POOL_LOCK:
        if _HTTP is None:
            _HTTP = requests.Session(discard_cookies=True, http_version="v2tls")
            gateway.rq = SimpleNamespace(get=_HTTP.get, post=_HTTP.post, exceptions=requests.exceptions)
    return gateway


def _preload() -> None:
    with contextlib.suppress(Exception):
        _gateway_module()


def _auth_error(exc: Exception) -> bool:
    return type(exc).__name__ == "AuthError" or getattr(exc, "status", None) in (401, 403)


def _open_gateway(cookies: str, account_id: str = "", vm_id: str | None = None) -> Any:
    gateway = _gateway_module()
    key = (account_id, _cookie_hash(cookies))
    with _POOL_LOCK:
        now = time.monotonic()
        for expired in [k for k, (_, until) in _TOKEN_CACHE.items() if until <= now]:
            del _TOKEN_CACHE[expired]
        token = _TOKEN_CACHE.get(key, (None, 0))[0]

    # This fallback only constructs a connection. No application RPC has run.
    for attempt in range(2):
        try:
            if not token:
                token = gateway.fetch_access_token(cookies)
                if account_id:
                    with _POOL_LOCK:
                        _TOKEN_CACHE[key] = (token, time.monotonic() + 600)
            gw = gateway.Gateway(cookies, vm_id=vm_id, access_token=token)
            return _enable_chunked_noise_send(gw)
        except Exception as exc:
            auth = _auth_error(exc)
            retry = not attempt and (auth or (vm_id and type(exc).__name__ == "GatewayError"))
            if auth or retry:
                with _POOL_LOCK:
                    _TOKEN_CACHE.pop(key, None)
            if not retry:
                raise
            token = vm_id = None


class _Exchange:
    """Per-call view used by muse-cli 0.3.34's native unary _exchange parser."""

    def __init__(self, channel):
        self.channel = channel
        self.frames = queue.Queue()
        self.sid = None

    def _open(self, *args, **kwargs):
        return self.channel.open(*args, waiter=self, **kwargs)

    def _read_frame(self, deadline):
        try:
            frame = self.frames.get(timeout=max(0, deadline - time.monotonic()))
        except queue.Empty:
            raise TimeoutError("gateway response timed out") from None
        if isinstance(frame, Exception):
            raise frame
        return frame


class _Channel:
    def __init__(self, key, gw):
        self.key = key
        self.gw = gw
        self.created = self.last_used = time.monotonic()
        self.lock = threading.Lock()
        self.open_lock = threading.Lock()
        self.waiters = {}
        self.closed = threading.Event()
        self.native_open = gw._open
        # Native request/call_json/download_file all use _exchange. Only
        # chat.stream calls _open directly and has no waiting consumer.
        gw._open = self.open
        gw._exchange = self.exchange
        self.reader = threading.Thread(target=self.read, name="muse-demux", daemon=True)

        # libcurl easy handles must not be entered concurrently. Only guard
        # nonblocking curl operations, never the WebSocket selector wait.
        curl = getattr(gw.ws, "curl", None)
        if curl is not None:
            io_lock = threading.RLock()

            def guarded(fn):
                def call(*args, **kwargs):
                    with io_lock:
                        return fn(*args, **kwargs)
                return call

            curl.ws_recv = guarded(curl.ws_recv)
            curl.ws_send = guarded(curl.ws_send)
            curl.close = guarded(curl.close)

    def expired(self):
        now = time.monotonic()
        return (self.closed.is_set() or _gateway_closed(self.gw)
                or now - self.last_used >= GW_IDLE_TTL_SECONDS
                or now - self.created >= GW_MAX_AGE_SECONDS)

    def open(self, *args, waiter=None, **kwargs):
        # The native _open increments gw.stream and sends a complete envelope.
        # Register first so even a synchronous response cannot race the waiter.
        with self.open_lock:
            with self.lock:
                if self.closed.is_set():
                    raise ConnectionError("gateway closed")
                if waiter is not None:
                    waiter.sid = self.gw.stream
                    self.waiters[waiter.sid] = waiter.frames
            try:
                return self.native_open(*args, **kwargs)
            except Exception as exc:
                # A partial write may have advanced the Noise send counter.
                self.stop(exc)
                raise

    def exchange(self, *args, **kwargs):
        waiter = _Exchange(self)
        try:
            return type(self.gw)._exchange(waiter, *args, **kwargs)
        finally:
            with self.lock:
                self.waiters.pop(waiter.sid, None)

    def read(self):
        try:
            while not self.expired():
                try:
                    frame = self.gw._read_frame(deadline=time.monotonic() + 0.5)
                except TimeoutError:
                    continue
                with self.lock:
                    frames = self.waiters.get(frame.stream_id)
                    if frames is not None:
                        frames.put(frame)
        except Exception as exc:
            self.stop(exc)
        finally:
            self.stop(ConnectionError("gateway closed"))
            # Only the reader closes the socket, after recv has returned.
            with self.open_lock, contextlib.suppress(Exception):
                self.gw.close()

    def stop(self, error):
        with self.lock:
            if self.closed.is_set():
                return
            self.closed.set()
            for frames in self.waiters.values():
                frames.put(error)
            self.waiters.clear()
        with _POOL_LOCK:
            if _GW_POOL.get(self.key) is self:
                del _GW_POOL[self.key]

    def close(self):
        self.stop(ConnectionError("gateway closed"))
        if threading.current_thread() is not self.reader:
            self.reader.join(timeout=1.5)


def _acquire_gateway(account_id: str, cookies: str, vm_id: str | None) -> _Channel:
    key = (account_id, _cookie_hash(cookies))
    with _POOL_LOCK:
        opening = _OPEN_LOCKS.setdefault(account_id, threading.Lock())
    with opening:
        with _POOL_LOCK:
            entry = _GW_POOL.get(key)
            if entry and not entry.expired():
                return entry
            stale = [_GW_POOL.pop(k) for k in list(_GW_POOL) if k[0] == account_id]
            for k in list(_TOKEN_CACHE):
                if k[0] == account_id and k != key:
                    del _TOKEN_CACHE[k]
        for old in stale:
            old.close()
        gw = _open_gateway(cookies, account_id, vm_id)
        channel = _Channel(key, gw)
        with _POOL_LOCK:
            _GW_POOL[key] = channel
            channel.reader.start()
        return channel


def _close_account(account_id: str) -> int:
    with _POOL_LOCK:
        opening = _OPEN_LOCKS.setdefault(account_id, threading.Lock())
    with opening:
        with _POOL_LOCK:
            entries = [_GW_POOL.pop(k) for k in list(_GW_POOL) if k[0] == account_id]
            for k in list(_TOKEN_CACHE):
                if k[0] == account_id:
                    del _TOKEN_CACHE[k]
        for channel in entries:
            channel.close()
        return len(entries)


def _close_all() -> None:
    with _POOL_LOCK:
        entries = list(_GW_POOL.values())
        _GW_POOL.clear()
        _TOKEN_CACHE.clear()
    for channel in entries:
        channel.stop(ConnectionError("bridge shutdown"))
    for channel in entries:
        channel.close()


def _clean_text(raw: Any) -> str:
    return _HATCH_MARKER_RE.sub("", str(raw or "")).strip()


def _is_commentary(event: dict[str, Any]) -> bool:
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
    meta = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    return bool(
        meta.get("public_commentary")
        or str(meta.get("message_kind") or "").lower() == "commentary"
        or str(meta.get("recipient") or "").lower() == "commentary"
    )


def _classify_file_kind(path: str, mime: str | None, hint: str | None = None) -> str:
    m = (mime or "").lower()
    p = (path or "").lower().split("?", 1)[0]
    if hint in ("image", "video", "audio"):
        return hint
    if m.startswith("image/") or p.endswith((".png", ".jpg", ".jpeg", ".webp", ".gif")):
        return "image"
    if m.startswith("video/") or p.endswith((".mp4", ".webm", ".mov")):
        return "video"
    if m.startswith("audio/") or p.endswith((".mp3", ".wav", ".ogg", ".m4a")):
        return "audio"
    if m in ("text/html", "application/xhtml+xml") or p.endswith((".html", ".htm")):
        return "html"
    if m in ("text/markdown", "text/x-markdown") or p.endswith((".md", ".markdown")):
        return "markdown"
    return "file"


def _sniff_mime(data: bytes, path: str, fallback: str | None = None) -> str:
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if len(data) >= 12 and data[4:8] == b"ftyp":
        return "video/mp4"
    if data.startswith(b"\x1a\x45\xdf\xa3"):
        return "video/webm"
    if fallback:
        return fallback
    p = (path or "").lower().split("?", 1)[0]
    if p.endswith((".md", ".markdown")):
        return "text/markdown; charset=utf-8"
    if p.endswith((".html", ".htm")):
        return "text/html; charset=utf-8"
    guessed, _ = mimetypes.guess_type(p)
    return guessed or "application/octet-stream"


def _normalize_history_event(event: dict[str, Any]) -> dict[str, Any]:
    payload = event.get("payload") if isinstance(event.get("payload"), dict) else {}
    seq = int(event.get("seq") or 0)
    event_name = str(event.get("event_name") or "")
    role = str(event.get("role") or payload.get("role") or "")
    msg_id = str(payload.get("message_id") or event.get("message_id") or "").strip()
    reply_to = str(payload.get("reply_to_message_id") or event.get("reply_to_message_id") or "").strip()
    status = str(payload.get("status") or "").strip()
    commentary = _is_commentary(event)
    proactive = bool(msg_id and reply_to and msg_id == reply_to)

    html_content: str | None = None
    card_obj: dict[str, Any] | None = None
    norm_files: list[dict[str, Any]] = []
    seen_paths: set[str] = set()

    def _add_file(path: str, name: str | None = None, mime: str | None = None, hint: str | None = None, byte_len: int | None = None) -> None:
        p = str(path or "").strip()
        if not p or p in seen_paths:
            return
        seen_paths.add(p)
        label = str(name or p.rsplit("/", 1)[-1] or "artifact").strip()
        norm_files.append({
            "name": label[:160],
            "path": p,
            "kind": _classify_file_kind(p, mime, hint),
            "mime": mime or None,
            "byteLen": int(byte_len) if isinstance(byte_len, (int, float)) and byte_len >= 0 else None,
        })

    # Prefer muse_cli.bridge.to_message for rich extraction (delta.presentation, resources, uploads, cards)
    rich_row: dict[str, Any] | None = None
    try:
        from muse_cli.bridge import to_message

        rich_row = to_message(event)
    except Exception:
        rich_row = None

    if event_name == "delta.presentation":
        p_kind = str(payload.get("kind") or "")
        p_data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        if p_kind == "html" and isinstance(p_data.get("html"), str) and p_data["html"].strip():
            html_content = p_data["html"]

    if isinstance(rich_row, dict):
        if rich_row.get("role"):
            role = str(rich_row["role"])
        if rich_row.get("id") and not msg_id:
            msg_id = str(rich_row["id"])
        if rich_row.get("push"):
            proactive = True
        for f in rich_row.get("files") or []:
            if isinstance(f, dict) and f.get("path"):
                _add_file(
                    str(f["path"]),
                    name=f.get("label") or f.get("name"),
                    mime=f.get("mime"),
                    hint=f.get("kind"),
                    byte_len=f.get("byte_len"),
                )
        raw_card = rich_row.get("card")
        if isinstance(raw_card, dict) and raw_card.get("title"):
            card_obj = {
                "id": str(raw_card.get("id") or "") or None,
                "kind": str(raw_card.get("kind") or "card"),
                "title": str(raw_card["title"])[:200],
                "subtitle": str(raw_card.get("subtitle") or "")[:300] or None,
                "url": str(raw_card.get("url") or "") or None,
                "status": str(raw_card.get("status") or "") or None,
            }

    # Some user echoes only carry upload metadata, without display text.
    raw_files = payload.get("files") if isinstance(payload.get("files"), list) else []
    uploads = payload.get("uploads") if isinstance(payload.get("uploads"), list) else []
    for f in raw_files + uploads:
        if isinstance(f, dict):
            _add_file(
                str(f.get("path") or f.get("url") or ""),
                name=f.get("filename") or f.get("name"),
                mime=f.get("mime") or f.get("mime_type"),
                byte_len=f.get("byte_len") or f.get("bytes_len"),
            )

    raw_text = (
        (rich_row.get("text") if isinstance(rich_row, dict) else None)
        or payload.get("display_text")
        or payload.get("content")
        or event.get("display_text")
        or event.get("text")
        or ""
    )
    text = _clean_text(raw_text)

    is_final_reply = False
    if not commentary and not proactive and event_name == "message.assistant":
        try:
            from muse_cli.cli import is_reply

            is_final_reply = bool(is_reply(event, 0))
        except Exception:
            is_final_reply = bool(status and text)
    elif event_name == "delta.presentation" and (norm_files or html_content or card_obj):
        if not role:
            role = "assistant"

    return {
        "seq": seq,
        "eventName": event_name,
        "role": role,
        "messageId": msg_id or None,
        "replyToMessageId": reply_to or None,
        "status": status or None,
        "text": text,
        "isCommentary": commentary,
        "isProactivePush": proactive,
        "isFinalReply": is_final_reply,
        "files": norm_files,
        "hasUploads": bool(raw_files or uploads),
        "html": html_content,
        "card": card_obj,
    }


def _normalize_approvals(raw: Any, now_ms: int) -> list[dict[str, Any]]:
    if not isinstance(raw, dict):
        return []
    rows = raw.get("pending_approvals")
    if not isinstance(rows, list):
        rows = raw.get("pending")
    if not isinstance(rows, list):
        return []

    newest: dict[str, tuple[float, dict[str, Any]]] = {}
    for item in rows:
        if not isinstance(item, dict):
            continue
        aid = str(item.get("approval_id") or "").strip()
        if not aid:
            continue
        expires = item.get("request_expires_at_ms") or item.get("expires_at_ms")
        if isinstance(expires, (int, float)) and expires > 0 and expires < now_ms:
            continue
        req_ts = float(item.get("requested_at_ms") or 0)
        if aid not in newest or req_ts >= newest[aid][0]:
            newest[aid] = (req_ts, item)

    out: list[dict[str, Any]] = []
    for _, item in sorted(newest.values(), key=lambda p: p[0]):
        aid = str(item.get("approval_id") or "").strip()
        title = str(item.get("summary_title") or item.get("action_label") or "Meta Muse 审批").strip()
        action = str(item.get("action_description") or item.get("action_label") or title).strip()
        summary = str(item.get("purpose_summary") or item.get("short_explanation") or "").strip()
        out.append({
            "id": aid,
            "sessionId": str(item.get("session_id") or "").strip() or None,
            "title": title[:200],
            "action": (action or title)[:300],
            "summary": summary[:500],
            "expiresAtMs": item.get("request_expires_at_ms") or item.get("expires_at_ms"),
            "revision": item.get("message_revision"),
            "url": "https://muse.ai/",
        })
    return out


def _target_path(filename: str, seq: int) -> str:
    stem, ext = os.path.splitext(filename.replace("\\", "/").rsplit("/", 1)[-1])
    stem = re.sub(r"[^a-zA-Z0-9._-]+", "_", stem).strip("._-")[:120] or "file"
    ext = ext if re.fullmatch(r"\.[a-zA-Z0-9]{1,16}", ext) else ""
    return f"{FILES_DIR}/{stem}_{seq}_{uuid.uuid4().hex[:4]}{ext}"


def _upload_file(gw: Any, source: Any, size: int, final_path: str) -> None:
    staged = size > CHUNK_SIZE
    path = f"{FILES_DIR}/.upload-{uuid.uuid4()}.part" if staged else final_path
    try:
        remaining = size
        while True:
            count = min(remaining, CHUNK_SIZE)
            chunk = source.read(count)
            if len(chunk) != count:
                raise IOError("incomplete local attachment")
            first = remaining == size
            gw.call_json("fs.write", body={
                "path": path,
                "data_base64": base64.b64encode(chunk).decode("ascii"),
                "overwrite": first,
                "append": not first,
                "create_parent": first,
            }, timeout=30)
            remaining -= count
            if not remaining:
                break
        if staged:
            st = gw.call_json("fs.stat", body={"path": path}, timeout=15)
            if st.get("kind") != "file" or int(st.get("size") or -1) != size:
                raise IOError("incomplete staged attachment")
            gw.call_json("fs.rename", body={
                "source": path, "destination": final_path, "create_parent": True, "overwrite": True,
            }, timeout=20)
    except Exception:
        if staged:
            with contextlib.suppress(Exception):
                gw.call_json("fs.delete", body={"path": path, "recursive": False}, timeout=10)
        raise


def _build_chat_items(gw: Any, text: str, attachments: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    inline_used = 0
    # Use a fresh sequence per send to avoid overwriting older same-name uploads.
    for seq, attachment in enumerate(attachments or [], time.time_ns()):
        filename = attachment["filename"]
        mime = attachment.get("mimeType") or "application/octet-stream"
        item = {"mime_type": mime, "filename": filename}
        with open(attachment["localPath"], "rb") as source:
            size = os.fstat(source.fileno()).st_size
            if attachment.get("size", size) != size:
                raise IOError("attachment size changed")
            if size < INLINE_SINGLE_MAX and inline_used + size <= INLINE_TOTAL_MAX:
                data = source.read(size)
                if len(data) != size:
                    raise IOError("incomplete local attachment")
                is_image = mime.startswith("image/") or attachment.get("kind") == "image"
                item.update(type="image" if is_image else "file", data_base64=base64.b64encode(data).decode("ascii"))
                inline_used += size
            else:
                path = _target_path(filename, seq)
                _upload_file(gw, source, size, path)
                item.update(type="file_ref", path=path)
        items.append(item)
    if text.strip():
        items.append({"type": "text", "text": text})
    return items


def _handle_rpc(method: str, params: dict[str, Any]) -> dict[str, Any]:
    if method == "ping":
        import muse_cli

        return {
            "ok": True,
            "museCliVersion": getattr(muse_cli, "__version__", "unknown"),
            "pythonVersion": sys.version.split()[0],
            "pid": os.getpid(),
        }

    if method == "proxy.test":
        from curl_cffi import requests as rq

        started = time.monotonic()
        r = rq.get("https://muse.ai/", impersonate="chrome", timeout=15, allow_redirects=True)
        latency_ms = int((time.monotonic() - started) * 1000)
        exit_ip = None
        try:
            ip_res = rq.get("https://api.ipify.org?format=json", impersonate="chrome", timeout=6)
            if ip_res.status_code == 200:
                exit_ip = str(ip_res.json().get("ip") or "") or None
        except Exception:
            exit_ip = None
        return {
            "ok": r.status_code < 500,
            "statusCode": r.status_code,
            "museReachable": r.status_code < 500,
            "latencyMs": latency_ms,
            "exitIp": exit_ip,
        }

    if method == "http.request":
        from curl_cffi import requests as rq

        url = str(params.get("url") or "").strip()
        if not (url.startswith("https://") or url.startswith("http://127.0.0.1") or url.startswith("http://localhost")):
            raise ValueError("http.request 仅允许 https 或本机回环地址")
        http_method = str(params.get("method") or "GET").upper()
        if http_method not in ("GET", "POST"):
            raise ValueError("http.request 仅支持 GET/POST")
        headers = params.get("headers") if isinstance(params.get("headers"), dict) else {}
        body = params.get("body")
        timeout = max(3, min(60, int(params.get("timeoutSec") or 30)))
        r = rq.request(
            http_method,
            url,
            headers={str(k): str(v) for k, v in headers.items()},
            data=body.encode("utf-8") if isinstance(body, str) else None,
            timeout=timeout,
            allow_redirects=False,
        )
        text = r.text[:512 * 1024]
        return {"status": r.status_code, "text": text}

    if method == "account.close":
        account_id = str(params.get("accountId") or "")
        return {"closed": _close_account(account_id)}

    account_id = str(params.get("accountId") or "")
    cookies = str(params.get("cookies") or "")
    if not account_id or not cookies:
        raise ValueError("missing accountId or cookies")

    vm_id = str(params.get("vmId") or "").strip() or None
    info = {}
    if method == "account.verify" and (not vm_id or params.get("discoverIdentity")):
        # A replacement cookie may belong to a different remote identity.
        info = _gateway_module().fetch_session_info(cookies)
        vm_id = info["vm_id"]

    pooled = params.get("usePool", True) and not params.get("discoverIdentity")
    read_only = method in {"vm.health", "sessions.list", "chat.history", "approvals.list",
                           "media.fetch", "computer.context", "computer.preview", "account.verify",
                           "connectors.list", "connectors.get", "custom_connectors.list",
                           "peers.overview"}
    for attempt in range(2):
        channel = _acquire_gateway(account_id, cookies, vm_id) if pooled else None
        if channel:
            gw = channel.gw
        elif vm_id:
            gw = _open_gateway(cookies, account_id, vm_id)
        else:
            gw = _open_gateway(cookies)
        try:
            result = _invoke(gw, method, params, info)
            if channel:
                channel.last_used = time.monotonic()
            return result
        except Exception as exc:
            if not _auth_error(exc):
                raise
            key = (account_id, _cookie_hash(cookies))
            with _POOL_LOCK:
                _TOKEN_CACHE.pop(key, None)
            if channel:
                channel.close()
            if attempt or not read_only:
                raise
            vm_id = None
        finally:
            if not channel:
                with contextlib.suppress(Exception):
                    gw.close()


def _validate_connector_id(raw: Any) -> str:
    cid = str(raw or "").strip()
    if not cid or not re.fullmatch(r"[A-Za-z0-9_.:/@-]{1,128}", cid):
        raise ValueError("非法的连接器 ID")
    return cid


def _extract_oauth_url(res: Any) -> str | None:
    if not isinstance(res, dict):
        return None
    for k in (
        "url",
        "auth_url",
        "authorize_url",
        "authorization_url",
        "redirect_url",
        "connect_url",
        "link_url",
        "reconnect_url",
        "oauth_url",
    ):
        v = res.get(k)
        if isinstance(v, str) and v.strip().startswith(("http://", "https://")):
            return v.strip()
    for nested_key in ("data", "result", "oauth", "link"):
        nested = res.get(nested_key)
        if isinstance(nested, dict):
            found = _extract_oauth_url(nested)
            if found:
                return found
    return None


def _normalize_connector_row(c: dict[str, Any], cid: str) -> dict[str, Any]:
    raw_accounts = c.get("accounts") if isinstance(c.get("accounts"), list) else None
    count = c.get("connected_account_count")
    if count is None and raw_accounts is not None:
        count = len(raw_accounts)
    icon = c.get("icon_url") or c.get("icon")
    cat = c.get("category") or c.get("group")
    mgmt = c.get("management_kind")
    return {
        "id": cid,
        "name": str(c.get("name") or c.get("title") or cid).strip(),
        "state": str(c.get("state") or c.get("status") or "disconnected").strip(),
        "needsReauth": bool(c.get("needs_reauth") or c.get("needsReauth")),
        "supportsMultipleAccounts": bool(
            c.get("supports_multiple_accounts") or c.get("supportsMultipleAccounts")
        ),
        "isCustom": bool(c.get("is_custom") or c.get("isCustom")),
        "description": str(c.get("description") or "").strip(),
        **({"category": str(cat).strip()} if isinstance(cat, str) and cat.strip() else {}),
        **(
            {"iconUrl": str(icon).strip()}
            if isinstance(icon, str) and icon.strip().startswith(("http://", "https://"))
            else {}
        ),
        **({"managementKind": str(mgmt).strip()} if isinstance(mgmt, str) and mgmt.strip() else {}),
        **(
            {"connectedAccountCount": max(0, int(count))}
            if isinstance(count, (int, float)) and not isinstance(count, bool)
            else {}
        ),
    }


# ---------------------------------------------------------------------------
# Phase H: Native Muse Network (Trusted Network `peers.*`) normalization
# ---------------------------------------------------------------------------

def _iso_now() -> str:
    now = time.time()
    millis = int((now % 1) * 1000)
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{millis:03d}Z"


def _peer_pick(obj: Any, *keys: str) -> Any:
    if not isinstance(obj, dict):
        return None
    for key in keys:
        value = obj.get(key)
        if value is not None and value != "":
            return value
    return None


def _peer_text(obj: Any, *keys: str) -> str:
    value = _peer_pick(obj, *keys)
    return str(value).strip() if value is not None else ""


def _peer_dict(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    out = dict(raw)
    for wrapper in ("data", "result"):
        inner = raw.get(wrapper)
        if isinstance(inner, dict):
            merged = dict(inner)
            for key, value in raw.items():
                if key != wrapper:
                    merged.setdefault(key, value)
            out = merged
    return out


def _peer_list(raw: Any, *keys: str) -> list[Any]:
    if isinstance(raw, list):
        return raw
    if not isinstance(raw, dict):
        return []
    for layer in (raw, raw.get("data"), raw.get("result")):
        if isinstance(layer, list):
            return layer
        if isinstance(layer, dict):
            for key in (*keys, "items", "list", "rows", "results", "data"):
                value = layer.get(key)
                if isinstance(value, list):
                    return value
                if isinstance(value, dict):
                    for inner_key in ("items", "list", "rows", "data"):
                        inner = value.get(inner_key)
                        if isinstance(inner, list):
                            return inner
    return []


def _norm_peer(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    nested = raw.get("peer") if isinstance(raw.get("peer"), dict) else {}

    def pick(*keys: str) -> Any:
        value = _peer_pick(raw, *keys)
        return value if value is not None else _peer_pick(nested, *keys)

    muse_id = str(pick("muse_id", "peer_muse_id", "museId", "peerMuseId", "id") or "").strip()
    if not muse_id:
        return None
    display = str(
        pick("display_name", "displayName", "peer_name", "peerName", "name", "label", "handle")
        or muse_id
    ).strip()
    item: dict[str, Any] = {"museId": muse_id, "displayName": display or muse_id}
    connection_id = pick("connection_id", "connectionId")
    if connection_id:
        item["connectionId"] = str(connection_id)
    state = pick("connection_state", "connectionState", "state", "status")
    if state:
        item["state"] = str(state)
    updated = pick("updated_at", "updatedAt", "last_seen_at", "lastSeenAt")
    if updated is not None:
        item["updatedAt"] = str(updated)
    item["raw"] = raw
    return item


def _norm_invite(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    row = _peer_dict(raw)
    nested = row.get("invite") if isinstance(row.get("invite"), dict) else {}

    def pick(*keys: str) -> Any:
        value = _peer_pick(row, *keys)
        return value if value is not None else _peer_pick(nested, *keys)

    invite_id = str(pick("invite_id", "inviteId", "id") or "").strip()
    if not invite_id:
        return None
    item: dict[str, Any] = {"inviteId": invite_id, "link": None, "raw": raw}
    link = str(
        pick("link", "invite_link", "inviteLink", "url", "invite_url", "inviteUrl", "share_link", "shareLink")
        or ""
    ).strip()
    if link:
        item["link"] = link
    for field, keys in (
        ("status", ("status", "state")),
        ("targetName", ("target_name", "targetName", "target_display_name", "targetDisplayName")),
        ("createdAt", ("created_at", "createdAt")),
        ("expiresAt", ("expires_at", "expiresAt")),
    ):
        value = pick(*keys)
        if value is not None and value != "":
            item[field] = str(value)
    return item


def _norm_inbox(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    row = _peer_dict(raw)
    delivery_id = _peer_text(row, "delivery_id", "deliveryId", "id")
    if not delivery_id:
        return None
    item: dict[str, Any] = {"deliveryId": delivery_id, "raw": raw}
    for field, keys in (
        ("fromMuseId", ("from_muse_id", "fromMuseId", "sender_muse_id", "senderMuseId", "peer_muse_id", "peerMuseId")),
        ("fromName", ("from_name", "fromName", "sender_name", "senderName", "peer_name", "peerName", "display_name", "displayName")),
        ("inviteId", ("invite_id", "inviteId")),
        ("message", ("message", "text", "note", "preview", "body", "summary")),
        ("createdAt", ("created_at", "createdAt", "received_at", "receivedAt")),
    ):
        value = _peer_pick(row, *keys)
        if value is not None and value != "":
            item[field] = str(value)
    return item


def _norm_request(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    row = _peer_dict(raw)
    nested = row.get("request") if isinstance(row.get("request"), dict) else {}
    gen_id = _peer_text(
        row, "relationship_generation_id", "relationshipGenerationId", "generation_id", "generationId", "id"
    ) or _peer_text(nested, "relationship_generation_id", "relationshipGenerationId", "id")
    if not gen_id:
        return None
    item: dict[str, Any] = {"relationshipGenerationId": gen_id, "raw": raw}
    for field, keys in (
        ("peerMuseId", ("peer_muse_id", "peerMuseId", "muse_id", "museId", "from_muse_id", "fromMuseId")),
        ("peerName", ("peer_name", "peerName", "display_name", "displayName", "from_name", "fromName")),
        ("status", ("status", "state")),
        ("createdAt", ("created_at", "createdAt", "requested_at", "requestedAt")),
    ):
        value = _peer_pick(row, *keys)
        if value is None:
            value = _peer_pick(nested, *keys)
        if value is not None and value != "":
            item[field] = str(value)
    sas = _peer_pick(row, "sas_code", "sasCode", "sas", "verification_code", "verificationCode")
    if sas is None:
        sas = _peer_pick(nested, "sas_code", "sasCode", "sas", "verification_code", "verificationCode")
    item["sasCode"] = str(sas).strip() if sas is not None and str(sas).strip() else None
    return item


def _norm_activity(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    row = _peer_dict(raw)
    activity_id = _peer_text(row, "activity_id", "activityId", "id")
    if not activity_id:
        return None
    item: dict[str, Any] = {"activityId": activity_id, "raw": raw}
    for field, keys in (
        ("peerMuseId", ("peer_muse_id", "peerMuseId", "muse_id", "museId")),
        ("peerName", ("peer_name", "peerName", "display_name", "displayName")),
        ("summary", ("summary", "message", "description", "text", "title", "label")),
        ("kind", ("kind", "type", "activity_type", "activityType")),
        ("createdAt", ("created_at", "createdAt", "timestamp", "at")),
    ):
        value = _peer_pick(row, *keys)
        if value is not None and value != "":
            item[field] = str(value)
    return item


def _peer_overview(gw, params: dict[str, Any]) -> dict[str, Any]:
    account_id = str(params.get("accountId") or "")
    status_raw = gw.call_json("peers.status", body={}, timeout=15)
    st = _peer_dict(status_raw)
    identity = st.get("identity") if isinstance(st.get("identity"), dict) else {}
    muse_id = _peer_text(identity, "muse_id", "museId", "id") or _peer_text(
        st, "muse_id", "museId", "peer_muse_id", "peerMuseId", "id"
    )
    supported_raw = st.get("supported")
    supported = bool(supported_raw) if supported_raw is not None else True
    availability = _peer_text(st, "availability", "state", "status") or (
        "available" if supported else "unavailable"
    )
    raw_features = st.get("features")
    if isinstance(raw_features, dict):
        features = sorted(str(k) for k, v in raw_features.items() if v)
    elif isinstance(raw_features, list):
        features = [str(x) for x in raw_features if isinstance(x, (str, int, float))]
    else:
        features = []
    disabled = (not supported) or availability.lower() in (
        "disabled", "unavailable", "unsupported", "not_supported", "not_available", "off"
    )
    peers_raw = invites_raw = inbox_raw = requests_raw = activity_raw = None
    if not disabled:
        def safe_call(route: str, body: dict[str, Any] | None = None, timeout: int = 15) -> Any:
            try:
                return gw.call_json(route, body=body or {}, timeout=timeout)
            except Exception:
                return None

        peers_raw = safe_call("peers.list", {"limit": 100})
        invites_raw = safe_call("peers.invites.list")
        inbox_raw = safe_call("peers.inbox.list")
        requests_raw = safe_call("peers.requests.list")
        activity_raw = safe_call("peers.activity.list")

    peers = [p for p in (_norm_peer(x) for x in _peer_list(peers_raw, "peers", "connections")) if p]
    invites = [i for i in (_norm_invite(x) for x in _peer_list(invites_raw, "invites", "invitations")) if i]
    inbox = [i for i in (_norm_inbox(x) for x in _peer_list(inbox_raw, "inbox", "deliveries", "items", "invitations")) if i]
    requests = [r for r in (_norm_request(x) for x in _peer_list(requests_raw, "requests", "items")) if r]
    activity = [a for a in (_norm_activity(x) for x in _peer_list(activity_raw, "activity", "events", "items")) if a]

    def count_or(status_keys: tuple[str, ...], items: list[Any], raw: Any) -> int:
        if raw is not None:
            return len(items)
        value = _peer_pick(st, *status_keys)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return max(0, int(value))
        return len(items)

    return {
        "status": {
            "accountId": account_id,
            "museId": muse_id or None,
            "supported": supported,
            "availability": availability,
            "features": features,
            "peerCount": count_or(("peer_count", "peerCount"), peers, peers_raw),
            "inboxCount": count_or(("inbox_count", "inboxCount", "pending_inbox_count"), inbox, inbox_raw),
            "requestCount": count_or(("request_count", "requestCount", "pending_request_count"), requests, requests_raw),
            "syncedAt": _iso_now(),
        },
        "peers": peers,
        "invites": invites,
        "inbox": inbox,
        "requests": requests,
        "activity": activity,
    }


def _parse_invite_link(link: str) -> tuple[str | None, str | None]:
    try:
        from urllib.parse import parse_qs, unquote, urlparse

        parsed = urlparse(link)
        query = parse_qs(parsed.query)
        fragment = parse_qs(parsed.fragment)
        token = None
        for source in (query, fragment):
            for key in ("token", "invite_token", "inviteToken", "code", "t"):
                values = source.get(key)
                if values and values[0].strip():
                    token = values[0].strip()
                    break
            if token:
                break
        invite_id = None
        for key in ("invite_id", "inviteId", "invite", "id"):
            values = query.get(key)
            if values and values[0].strip():
                invite_id = values[0].strip()
                break
        if invite_id is None and parsed.scheme in ("muse", "muse-peer"):
            parts = [part for part in parsed.path.split("/") if part]
            if parts:
                invite_id = unquote(parts[-1])
        return token, invite_id
    except Exception:
        return None, None


def _invoke(gw, method, params, info):
    if method == "peers.overview":
        return _peer_overview(gw, params)
    if method == "account.verify":
        health = gw.call_json("vm.health", body={}, timeout=12)
        sessions_raw = gw.call_json("sessions.list", body={}, timeout=12)
        sessions = sessions_raw.get("sessions") if isinstance(sessions_raw, dict) else []
        identity = info.get("user_id") or info.get("muse_id") or info.get("vm_id")
        return {
            "ok": True,
            "vmId": gw.vm_id,
            "remoteIdentity": str(identity).strip() if identity else None,
            "health": health if isinstance(health, dict) else {"status": str(health or "ok")},
            "sessionCount": len(sessions) if isinstance(sessions, list) else 0,
        }

    if method == "vm.health":
        raw = gw.call_json("vm.health", body={}, timeout=12)
        return {
            "ok": True,
            "vmId": getattr(gw, "vm_id", None),
            "health": raw if isinstance(raw, dict) else {"status": str(raw or "ok")},
        }

    if method == "sessions.list":
        raw = gw.call_json("sessions.list", body={}, timeout=15)
        rows = raw.get("sessions") if isinstance(raw, dict) else []
        sessions = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict) or not row.get("session_id"):
                continue
            sessions.append({
                "sessionId": str(row["session_id"]),
                "title": str(row.get("title") or ""),
                "isPrimary": bool(row.get("is_primary")),
                "updatedAtMs": int(row.get("updated_at_ms") or 0),
            })
        return {"sessions": sessions}

    if method == "session.start":
        title = str(params.get("title") or "Muse Fleet").strip()[:80]
        started = gw.call_json(
            "session.start",
            body={"origin": "fresh", "lifecycle": "persistent"},
            timeout=15,
        )
        session_id = str((started or {}).get("session_id") or (started or {}).get("id") or "").strip()
        if not session_id:
            raise RuntimeError("session.start returned empty session_id")
        # Best-effort rename: never lose session_id if rename fails
        try:
            gw.call_json("session.rename", body={"session_id": session_id, "title": title}, timeout=10)
        except Exception:
            pass
        return {"sessionId": session_id, "title": title}

    if method == "chat.history":
        session_id = str(params.get("sessionId") or "").strip()
        limit = max(1, min(100, int(params.get("limit") or 20)))
        body: dict[str, Any] = {"limit": limit}
        if session_id:
            body["session_id"] = session_id
        if params.get("beforeSeq") is not None:
            body["before_seq"] = int(params["beforeSeq"])
        raw = gw.call_json("chat.history", body=body, timeout=15)
        raw_events = raw.get("chat_events") if isinstance(raw, dict) else []
        events = [_normalize_history_event(ev) for ev in raw_events if isinstance(ev, dict)]
        events.sort(key=lambda e: e["seq"])
        max_seq = max((e["seq"] for e in events), default=0)
        return {
            "sessionId": str((raw or {}).get("session_id") or session_id or ""),
            "events": events,
            "maxSeq": max_seq,
            "hasMore": bool((raw or {}).get("has_more", len(events) >= limit and events[0]["seq"] > 1)),
            "oldestSeq": events[0]["seq"] if events else None,
        }

    if method == "chat.send":
        # STRICTLY SINGLE-SHOT. Never retry on error!
        session_id = str(params.get("sessionId") or "").strip()
        text = str(params.get("text") or "")
        node_id = str(params.get("nodeId") or "").strip()
        attachments = params.get("attachments")
        if not node_id or not (text.strip() or attachments):
            raise ValueError("chat.send requires nodeId and text or attachments")
        send_body: dict[str, Any] = {
            "items": _build_chat_items(gw, text, attachments),
            "node_id": node_id,
            "capabilities": {},
        }
        if session_id:
            send_body["session_id"] = session_id
        stream_id = gw._open("chat.stream", body=send_body)
        return {"sent": True, "streamId": stream_id, "sessionId": session_id or None}

    if method == "chat.cancel":
        session_id = str(params.get("sessionId") or "").strip()
        body = {"session_id": session_id} if session_id else {}
        raw = gw.call_json("chat.cancel", body=body, timeout=15)
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    if method == "approvals.list":
        raw = gw.call_json("egress.approvals", body={}, timeout=15)
        return {"approvals": _normalize_approvals(raw, int(time.time() * 1000))}

    if method == "media.fetch":
        ref = str(params.get("path") or "").strip()
        if not ref:
            raise ValueError("media.fetch requires path")
        raw_bytes = gw.download_file(ref)
        data = bytes(raw_bytes or b"")
        if not data:
            raise RuntimeError("媒体文件为空或不存在")
        if len(data) > 25 * 1024 * 1024:
            raise RuntimeError("媒体文件超过 25 MB 预览上限")
        mime = _sniff_mime(data, ref, params.get("mime"))
        return {
            "mime": mime,
            "size": len(data),
            "base64": base64.b64encode(data).decode("ascii"),
        }

    if method == "computer.context":
        ctx = gw.call_json("computer.context", timeout=12)
        raw_tasks = ctx.get("tasks") if isinstance(ctx, dict) else []
        tasks = []
        for t in raw_tasks if isinstance(raw_tasks, list) else []:
            if not isinstance(t, dict):
                continue
            tid = str(t.get("browser_task_id") or t.get("task_id") or "").strip()
            st = str(t.get("status") or "").strip().lower()
            if not tid or st in ("closed", "completed", "failed", "cancelled"):
                continue
            site = t.get("current_site") if isinstance(t.get("current_site"), dict) else {}
            url = str(site.get("url") or t.get("current_url") or "").strip()
            domain = str(site.get("domain") or "").strip() or (
                url.split("://", 1)[-1].split("/", 1)[0] if url else ""
            )
            title = str(site.get("page_title") or t.get("page_title") or "").strip()
            preview = t.get("preview") if isinstance(t.get("preview"), dict) else {}
            sha = ""
            for cand in (
                preview.get("sha256"),
                t.get("preview_sha256"),
                t.get("screenshot_sha256"),
                t.get("sha256"),
            ):
                s = str(cand or "").strip()
                if re.fullmatch(r"[a-fA-F0-9]{16,64}", s):
                    sha = s
                    break
            tasks.append({
                "browserTaskId": tid,
                "domain": domain,
                "url": url,
                "pageTitle": title,
                "previewSha256": sha,
                "stepCount": int(t.get("step_count") or 0),
                "displayStatus": str(t.get("display_status") or t.get("activity_title") or st or "运行中").strip(),
            })
        return {"tasks": tasks}

    if method == "computer.preview":
        task_id = str(params.get("taskId") or "").strip()
        sha = str(params.get("sha256") or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", task_id):
            raise ValueError("非法的浏览器任务 ID")
        if not re.fullmatch(r"[a-fA-F0-9]{16,64}", sha):
            raise ValueError("非法的预览哈希")
        raw = gw.request(
            "computer.preview",
            path_params={"task_id": task_id, "sha256": sha},
            timeout=15,
        )
        data = bytes(raw or b"")
        if not data:
            raise RuntimeError("预览图不存在")
        mime = _sniff_mime(data, "preview.webp", "image/webp")
        return {
            "mime": mime,
            "size": len(data),
            "base64": base64.b64encode(data).decode("ascii"),
        }

    if method == "connectors.list":
        raw = gw.call_json("connectors.list", timeout=15)
        rows = raw.get("connectors") if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
        connectors = []
        for c in rows if isinstance(rows, list) else []:
            if not isinstance(c, dict):
                continue
            cid = str(c.get("id") or c.get("connector_id") or "").strip()
            if not cid:
                continue
            connectors.append(_normalize_connector_row(c, cid))
        return {"connectors": connectors}

    if method == "connectors.get":
        cid = _validate_connector_id(params.get("connectorId"))
        raw = gw.call_json("connectors.get", path_params={"id": cid}, timeout=15)
        detail = _normalize_connector_row(raw if isinstance(raw, dict) else {}, cid)
        accounts: list[dict[str, Any]] = []
        if detail.get("supportsMultipleAccounts"):
            with contextlib.suppress(Exception):
                acc_raw = gw.call_json("connectors.accounts", path_params={"id": cid}, timeout=12)
                acc_rows = acc_raw.get("accounts") if isinstance(acc_raw, dict) else acc_raw
                for a in acc_rows if isinstance(acc_rows, list) else []:
                    if not isinstance(a, dict):
                        continue
                    aid = str(a.get("account_id") or a.get("id") or "").strip()
                    if not aid:
                        continue
                    accounts.append({
                        "accountId": aid,
                        "label": str(
                            a.get("display_name") or a.get("label") or a.get("email") or a.get("name") or aid
                        ).strip(),
                        **(
                            {"email": str(a["email"]).strip()}
                            if isinstance(a.get("email"), str) and a.get("email").strip()
                            else {}
                        ),
                        **(
                            {"state": str(a["state"]).strip()}
                            if isinstance(a.get("state"), str) and a.get("state").strip()
                            else {}
                        ),
                        "needsReauth": bool(a.get("needs_reauth")),
                    })
        webhooks: list[dict[str, Any]] = []
        with contextlib.suppress(Exception):
            wh_raw = gw.call_json("connectors.webhooks", path_params={"id": cid}, timeout=12)
            wh_rows = (
                wh_raw.get("webhooks") or wh_raw.get("sources")
                if isinstance(wh_raw, dict)
                else wh_raw
            )
            for w in wh_rows if isinstance(wh_rows, list) else []:
                if not isinstance(w, dict):
                    continue
                wid = str(w.get("id") or w.get("binding_id") or w.get("source_id") or "").strip()
                if not wid:
                    continue
                webhooks.append({
                    "id": wid,
                    **(
                        {"sourceId": str(w["source_id"]).strip()}
                        if isinstance(w.get("source_id"), str) and w.get("source_id").strip()
                        else {}
                    ),
                    **(
                        {"name": str(w.get("name") or w.get("title") or "").strip()}
                        if (w.get("name") or w.get("title"))
                        else {}
                    ),
                    **(
                        {"status": str(w["status"]).strip()}
                        if isinstance(w.get("status"), str) and w.get("status").strip()
                        else {}
                    ),
                    **(
                        {"bindingId": str(w["binding_id"]).strip()}
                        if isinstance(w.get("binding_id"), str) and w.get("binding_id").strip()
                        else {}
                    ),
                })
        permissions = None
        with contextlib.suppress(Exception):
            permissions = gw.call_json("connectors.permissions", path_params={"id": cid}, timeout=10)
        connect_info = None
        with contextlib.suppress(Exception):
            connect_info = gw.call_json("connectors.connect_info", path_params={"id": cid}, timeout=10)
        return {
            **detail,
            "accounts": accounts,
            "webhooks": webhooks,
            **({"permissions": permissions} if permissions is not None else {}),
            **({"connectInfo": connect_info} if connect_info is not None else {}),
        }

    if method == "connectors.connect":
        cid = _validate_connector_id(params.get("connectorId"))
        multi = bool(params.get("multiAccount"))
        capabilities = str(params.get("capabilities") or "").strip()
        extra_body = params.get("body") if isinstance(params.get("body"), dict) else {}
        body: dict[str, Any] = dict(extra_body)
        if params.get("apiKey"):
            body.setdefault("api_key", str(params["apiKey"]))
        if params.get("sessionId"):
            body.setdefault("session_id", str(params["sessionId"]))
        if multi:
            res = gw.call_json(
                "connectors.accounts_link",
                path_params={"id": cid, "capabilities": capabilities},
                body=body,
                timeout=15,
            )
        else:
            res = gw.call_json("connectors.connect", path_params={"id": cid}, body=body, timeout=15)
        return {
            "ok": True,
            "connectorId": cid,
            "url": _extract_oauth_url(res),
            "status": str(res.get("state") or res.get("status") or "").strip() or None
            if isinstance(res, dict)
            else None,
            "raw": res,
        }

    if method == "connectors.reconnect":
        cid = _validate_connector_id(params.get("connectorId"))
        conn_account = str(params.get("connectorAccountId") or "").strip()
        body = {"session_id": str(params["sessionId"])} if params.get("sessionId") else {}
        if conn_account:
            res = gw.call_json(
                "connectors.accounts_reconnect",
                path_params={"id": cid, "account_id": conn_account},
                body=body,
                timeout=15,
            )
        else:
            res = gw.call_json("connectors.reconnect", path_params={"id": cid}, body=body, timeout=15)
        return {
            "ok": True,
            "connectorId": cid,
            "url": _extract_oauth_url(res),
            "status": str(res.get("state") or res.get("status") or "").strip() or None
            if isinstance(res, dict)
            else None,
            "raw": res,
        }

    if method == "connectors.disconnect":
        cid = _validate_connector_id(params.get("connectorId"))
        conn_account = str(params.get("connectorAccountId") or "").strip()
        if conn_account:
            res = gw.call_json(
                "connectors.accounts_unlink",
                path_params={"id": cid, "account_id": conn_account},
                body={},
                timeout=15,
            )
        else:
            res = gw.call_json("connectors.disconnect", path_params={"id": cid}, body={}, timeout=15)
        return {
            "ok": True,
            "connectorId": cid,
            "url": None,
            "status": "disconnected",
            "raw": res,
        }

    if method == "custom_connectors.list":
        res = gw.call_json("custom_connectors.list", body={}, timeout=15)
        return {"raw": res}

    if method == "custom_connectors.register":
        payload = params.get("payload") if isinstance(params.get("payload"), dict) else {}
        body = dict(payload)
        for src, dst in (
            ("name", "name"),
            ("url", "url"),
            ("description", "description"),
            ("authType", "auth_type"),
            ("apiKey", "api_key"),
            ("oauthClientId", "client_id"),
            ("oauthClientSecret", "client_secret"),
            ("authorizationUrl", "authorization_url"),
            ("tokenUrl", "token_url"),
            ("scopes", "scopes"),
            ("headers", "headers"),
        ):
            if params.get(src) is not None and dst not in body:
                body[dst] = params[src]
        res = gw.call_json("custom_connectors.register", body=body, timeout=20)
        cid = str(
            (res.get("id") or res.get("connector_id") or body.get("name") or "")
            if isinstance(res, dict)
            else (body.get("name") or "")
        ).strip()
        return {
            "ok": True,
            "connectorId": cid or "custom",
            "url": _extract_oauth_url(res),
            "status": str(res.get("state") or res.get("status") or "registered").strip()
            if isinstance(res, dict)
            else "registered",
            "raw": res,
        }

    if method == "custom_connectors.delete":
        cid = _validate_connector_id(params.get("connectorId"))
        res = gw.call_json("custom_connectors.delete", body={"id": cid, "connector_id": cid}, timeout=15)
        return {"ok": True, "connectorId": cid, "url": None, "status": "deleted", "raw": res}

    if method == "peers.invite.create":
        note = str(params.get("note") or "").strip()
        body: dict[str, Any] = {"note": note[:500]} if note else {}
        created_raw = gw.call_json("peers.invites.create", body=body, timeout=15)
        created = _peer_dict(created_raw)
        nested = created.get("invite") if isinstance(created.get("invite"), dict) else {}
        invite_id = _peer_text(created, "invite_id", "inviteId", "id") or _peer_text(
            nested, "invite_id", "inviteId", "id"
        )
        if not invite_id:
            raise RuntimeError("peers.invites.create 未返回邀请 ID")
        link = _peer_text(
            created, "link", "invite_link", "inviteLink", "url", "invite_url", "inviteUrl"
        ) or _peer_text(nested, "link", "invite_link", "inviteLink", "url")
        token = _peer_text(created, "token", "invite_token", "inviteToken") or _peer_text(
            nested, "token", "invite_token", "inviteToken"
        )
        raw_link: Any = None
        if not link:
            try:
                raw_link = gw.call_json("peers.invites.link", path_params={"invite_id": invite_id}, timeout=15)
                link_obj = _peer_dict(raw_link)
                link = _peer_text(
                    link_obj, "link", "invite_link", "inviteLink", "url", "invite_url", "inviteUrl",
                    "share_link", "shareLink",
                )
                if not token:
                    token = _peer_text(link_obj, "token", "invite_token", "inviteToken")
            except Exception:
                link = ""
        result: dict[str, Any] = {"inviteId": invite_id, "link": link or None, "raw": created_raw}
        if token:
            result["token"] = token
        status = _peer_text(created, "status", "state") or _peer_text(nested, "status", "state")
        if status:
            result["status"] = status
        expires = _peer_pick(created, "expires_at", "expiresAt") or _peer_pick(nested, "expires_at", "expiresAt")
        if expires is not None:
            result["expiresAt"] = str(expires)
        if raw_link is not None:
            result["rawLink"] = raw_link
        return result

    if method == "peers.invite.accept":
        link = str(params.get("inviteLink") or "").strip()
        token = str(params.get("token") or "").strip()
        invite_id = str(params.get("inviteId") or "").strip()
        if link and not (token and invite_id):
            parsed_token, parsed_id = _parse_invite_link(link)
            if not token and parsed_token:
                token = parsed_token
            if not invite_id and parsed_id:
                invite_id = parsed_id
        if not (link or token or invite_id):
            raise ValueError("请提供邀请链接、邀请令牌或邀请 ID")
        open_body: dict[str, Any] = {}
        if link:
            open_body["link"] = link
            open_body["invite_link"] = link
        if token:
            open_body["token"] = token
        if invite_id:
            open_body["invite_id"] = invite_id
        opened_raw: Any = None
        try:
            opened_raw = gw.call_json("peers.invites.open", body=open_body, timeout=15)
        except Exception:
            opened_raw = None
        opened = _peer_dict(opened_raw)
        nested = opened.get("invite") if isinstance(opened.get("invite"), dict) else {}
        for source in (opened, nested):
            if not invite_id:
                invite_id = _peer_text(source, "invite_id", "inviteId", "id")
            if not token:
                token = _peer_text(source, "token", "invite_token", "inviteToken")
        accept_body: dict[str, Any] = {}
        if invite_id:
            accept_body["invite_id"] = invite_id
        if token:
            accept_body["token"] = token
        if link:
            accept_body["link"] = link
            accept_body["invite_link"] = link
        raw = gw.call_json("peers.invites.accept", body=accept_body, timeout=20)
        return {
            "ok": True,
            "inviteId": invite_id or None,
            "raw": raw if isinstance(raw, dict) else {"value": raw},
        }

    if method == "peers.invite.revoke":
        invite_id = str(params.get("inviteId") or "").strip()
        if not invite_id:
            raise ValueError("请提供邀请 ID")
        raw = gw.call_json("peers.invites.revoke", path_params={"invite_id": invite_id}, timeout=15)
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    if method == "peers.inbox.accept":
        delivery_id = str(params.get("deliveryId") or "").strip()
        if not delivery_id:
            raise ValueError("请提供收件箱投递 ID")
        raw = gw.call_json(
            "peers.inbox.acceptById",
            path_params={"delivery_id": delivery_id},
            timeout=20,
        )
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    if method == "peers.inbox.decline":
        delivery_id = str(params.get("deliveryId") or "").strip()
        if not delivery_id:
            raise ValueError("请提供收件箱投递 ID")
        raw = gw.call_json(
            "peers.inbox.decline",
            path_params={"delivery_id": delivery_id},
            body={"delivery_id": delivery_id},
            timeout=15,
        )
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    if method == "peers.request.confirm":
        gen_id = str(params.get("relationshipGenerationId") or "").strip()
        if not gen_id:
            raise ValueError("请提供关系代际 ID")
        raw = gw.call_json(
            "peers.requests.confirm",
            path_params={"relationship_generation_id": gen_id},
            timeout=20,
        )
        raw_obj = raw if isinstance(raw, dict) else {}
        sas = _peer_text(raw_obj, "sas_code", "sasCode", "sas", "verification_code", "verificationCode")
        result: dict[str, Any] = {"ok": True, "raw": raw_obj}
        if sas:
            result["sasCode"] = sas
        return result

    if method == "peers.request.sas":
        gen_id = str(params.get("relationshipGenerationId") or "").strip()
        if not gen_id:
            raise ValueError("请提供关系代际 ID")
        raw = gw.call_json(
            "peers.requests.sas",
            path_params={"relationship_generation_id": gen_id},
            timeout=15,
        )
        raw_obj = raw if isinstance(raw, dict) else {}
        sas = _peer_text(raw_obj, "sas_code", "sasCode", "sas", "code", "verification_code", "verificationCode")
        return {"sasCode": sas or None, "raw": raw_obj}

    if method == "peers.disconnect":
        connection_id = str(params.get("connectionId") or "").strip()
        muse_id = str(params.get("museId") or "").strip()
        if connection_id:
            raw = gw.call_json(
                "peers.connections.disconnect",
                path_params={"connection_id": connection_id},
                timeout=15,
            )
            return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}
        if not muse_id:
            raise ValueError("请提供要断开的 Peer 标识")
        def part(key: str) -> str:
            value = params.get(key)
            return "" if value is None else str(value)
        raw = gw.call_json(
            "peers.disconnect",
            path_params={
                "muse_id": muse_id,
                "relationship_generation_id": part("relationshipGenerationId"),
                "relationship_revision": part("relationshipRevision"),
                "relationship_started_at_ms": part("relationshipStartedAtMs"),
                "request_expires_at_ms": part("requestExpiresAtMs"),
            },
            timeout=20,
        )
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    if method == "peers.reset_conversation":
        muse_id = str(params.get("museId") or "").strip()
        if not muse_id:
            raise ValueError("请提供 Peer museId")
        raw = gw.call_json(
            "peers.reset_conversation",
            path_params={"muse_id": muse_id},
            timeout=15,
        )
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    if method == "peers.activity.dismiss":
        activity_id = str(params.get("activityId") or "").strip()
        if not activity_id:
            raise ValueError("请提供动态 ID")
        raw = gw.call_json(
            "peers.activity.dismiss",
            path_params={"activity_id": activity_id},
            timeout=15,
        )
        return {"ok": True, "raw": raw if isinstance(raw, dict) else {}}

    raise ValueError(f"unknown method: {method}")


def _dispatch_line(line: str) -> None:
    req_id = None
    try:
        msg = json.loads(line)
        req_id = msg.get("id")
        method = str(msg.get("method") or "")
        params = msg.get("params") if isinstance(msg.get("params"), dict) else {}
        result = _handle_rpc(method, params)
        _emit({"id": req_id, "ok": True, "result": result})
    except Exception as exc:
        code, friendly = _classify_error(exc)
        _emit({"id": req_id, "ok": False, "error": {"code": code, "message": friendly}})


def main() -> int:
    threading.Thread(target=_preload, name="muse-preload", daemon=True).start()
    try:
        workers = int(os.environ.get("MUSE_BRIDGE_WORKERS", "24"))
    except ValueError:
        workers = 24
    pool = concurrent.futures.ThreadPoolExecutor(
        max_workers=max(4, min(64, workers)), thread_name_prefix="muse-rpc"
    )
    try:
        for raw_line in sys.stdin:
            line = raw_line.strip()
            if not line:
                continue
            pool.submit(_dispatch_line, line)
    except KeyboardInterrupt:
        pass
    finally:
        pool.shutdown(wait=False, cancel_futures=True)
        _close_all()
        with contextlib.suppress(Exception):
            sys.stdout.flush()
            sys.stderr.flush()
        os._exit(0)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
