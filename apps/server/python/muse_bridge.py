"""Persistent stdio NDJSON bridge wrapping muse-cli for Muse Fleet Manager.

Security & reliability invariants:
- No plaintext cookies, proxy credentials, or state are ever written to disk.
- Proxy isolation is fixed per child process via Node BridgePool startup env;
  os.environ is NEVER mutated at runtime.
- chat.send is strictly single-shot (zero hidden retry) to preserve Node-side
  delivery_uncertain & zero-duplicate-dispatch guarantees.
- Each Gateway connection is serialized by a dedicated lock to protect Noise
  cipher state.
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
import struct
import sys
import threading
import time
import uuid
import weakref
from typing import Any

# Force UTF-8 on Windows stdio
try:
    sys.stdin.reconfigure(encoding="utf-8")
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)
except Exception:
    pass

GW_TTL_SECONDS = 240.0
CHUNK_SIZE = 512 * 1024
INLINE_SINGLE_MAX = 8 * 1024 * 1024
INLINE_TOTAL_MAX = 12 * 1024 * 1024
FILES_DIR = "workspace/user/files"
_HATCH_MARKER_RE = re.compile(r"\[\[?hatch_[a-zA-Z0-9_.:-]+\]?\]")

_STDOUT_LOCK = threading.Lock()
_POOL_LOCK = threading.Lock()
_OPEN_LOCKS = weakref.WeakValueDictionary()
_GW_POOL: dict[tuple[str, str], tuple[threading.Lock, Any, float]] = {}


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
                gw.ws.send_bytes(bytes(gw.noise.encrypt(fr.SerializeToString())))

    gw._send_envelope = _send_envelope
    return gw


def _open_gateway(cookies: str) -> Any:
    from muse_cli.gateway import Gateway

    return _enable_chunked_noise_send(Gateway(cookies))


def _acquire_gateway(account_id: str, cookies: str, use_pool: bool = True) -> tuple[threading.Lock, Any, tuple[str, str]]:
    key = (account_id, _cookie_hash(cookies))
    if not use_pool:
        return threading.Lock(), _open_gateway(cookies), key

    # Waiters keep the lock alive. Unrelated accounts can open gateways concurrently.
    with _POOL_LOCK:
        opening = _OPEN_LOCKS.setdefault(key, threading.Lock())
    with opening:
        return _get_or_open_gateway(key, cookies)


def _get_or_open_gateway(key: tuple[str, str], cookies: str) -> tuple[threading.Lock, Any, tuple[str, str]]:
    now = time.time()
    with _POOL_LOCK:
        # Evict any older credential entries for the same accountId
        stale_keys = [k for k in _GW_POOL if k[0] == key[0] and k != key]
        for sk in stale_keys:
            old = _GW_POOL.pop(sk, None)
            if old is not None:
                with contextlib.suppress(Exception):
                    old[1].close()

        entry = _GW_POOL.get(key)
        if entry is not None and (now - entry[2]) < GW_TTL_SECONDS and not _gateway_closed(entry[1]):
            return entry[0], entry[1], key
        if entry is not None:
            _GW_POOL.pop(key, None)
            with contextlib.suppress(Exception):
                entry[1].close()

    gw = _open_gateway(cookies)
    lock = threading.Lock()
    with _POOL_LOCK:
        _GW_POOL[key] = (lock, gw, time.time())
    return lock, gw, key


def _evict_gateway(key: tuple[str, str], gw: Any) -> None:
    with _POOL_LOCK:
        entry = _GW_POOL.get(key)
        if entry is None or entry[1] is not gw:
            return
        del _GW_POOL[key]
    with contextlib.suppress(Exception):
        gw.close()


def _close_account(account_id: str) -> int:
    closed = 0
    with _POOL_LOCK:
        keys = [k for k in _GW_POOL if k[0] == account_id]
        entries = [_GW_POOL.pop(k) for k in keys]
    for lock, gw, _ in entries:
        if lock.acquire(timeout=1.5):
            try:
                with contextlib.suppress(Exception):
                    gw.close()
                closed += 1
            finally:
                lock.release()
    return closed


def _close_all() -> None:
    with _POOL_LOCK:
        entries = list(_GW_POOL.values())
        _GW_POOL.clear()
    for _, gw, _ in entries:
        with contextlib.suppress(Exception):
            gw.close()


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

    if method == "account.verify":
        gw = None
        try:
            from muse_cli.gateway import fetch_session_info

            info = fetch_session_info(cookies)
            vm_id = str(info.get("vm_id") or "").strip() or None
            gw = _open_gateway(cookies)
            health = gw.call_json("vm.health", body={}, timeout=12)
            sessions_raw = gw.call_json("sessions.list", body={}, timeout=12)
            sessions = sessions_raw.get("sessions") if isinstance(sessions_raw, dict) else []
            remote_identity = (
                str(info.get("user_id") or info.get("muse_id") or vm_id or "").strip() or None
            )
            return {
                "ok": True,
                "vmId": vm_id,
                "remoteIdentity": remote_identity,
                "health": health if isinstance(health, dict) else {"status": str(health or "ok")},
                "sessionCount": len(sessions) if isinstance(sessions, list) else 0,
            }
        finally:
            if gw is not None:
                with contextlib.suppress(Exception):
                    gw.close()

    use_pool = bool(params.get("usePool", True))
    lock, gw, key = _acquire_gateway(account_id, cookies, use_pool=use_pool)
    try:
        with lock:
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

            raise ValueError(f"unknown method: {method}")
    except Exception:
        if use_pool:
            _evict_gateway(key, gw)
        raise
    finally:
        if not use_pool:
            with contextlib.suppress(Exception):
                gw.close()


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
