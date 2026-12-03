"""Local file handling for Hermes's remote inbox tools."""

import hashlib
import os
import re
import shutil
import stat
import tempfile
import time
from pathlib import Path
from urllib.parse import quote

if __package__:
    from .remote_transport import MAX_JSON, RemoteError, chunks, json_record
else:
    from remote_transport import MAX_JSON, RemoteError, chunks, json_record

MAX_UPLOAD = 50 * 1024 * 1024
MAX_DOWNLOAD = 64 * 1024 * 1024
CREDENTIAL = re.compile(
    r"token|secret|credential|password|passwd|private[-_]?key|id_rsa|id_ed25519|"
    r"\.pem$|\.key$|\.p12$|config\.ya?ml|auth\.json|\.env", re.I,
)
TYPES = {
    "jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif",
    "webp": "image/webp", "heic": "image/heic", "mp4": "video/mp4", "mov": "video/quicktime",
    "webm": "video/webm", "mp3": "audio/mpeg", "m4a": "audio/mp4", "ogg": "audio/ogg",
    "wav": "audio/wav", "pdf": "application/pdf", "txt": "text/plain", "md": "text/markdown",
    "csv": "text/csv", "json": "application/json", "zip": "application/zip", "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}


def safe_filename(name, fallback):
    base = re.split(r"[/\\]", name)[-1]
    cleaned = "".join("_" if ord(char) < 32 or char in '<>:"|?*' else char for char in base)
    cleaned = re.sub(r"_{2,}", "_", cleaned).lstrip(".").strip()
    return cleaned.encode("utf-16-le")[-240:].decode("utf-16-le", "ignore") or fallback


def upload_refusal(local, state):
    if local.is_relative_to(state):
        return "it is inside beeper-inbox's private state"
    if any(part.startswith(".") for part in local.parts):
        return "hidden files and folders (such as .env or .ssh) can't be sent"
    if CREDENTIAL.search(local.name):
        return "the filename looks like a credential or configuration file"
    if "mcp-tokens" in local.parts:
        return "it is inside Hermes's MCP token store"
    return ""


def upload(endpoint, home, args):
    given = args.get("path")
    source = Path(given.strip()) if isinstance(given, str) else Path()
    if not source.is_absolute():
        raise RemoteError("path must be an absolute path to a file on Hermes's machine", "bad_argument")
    try:
        local = source.resolve(strict=True)
        original = local.lstat()
    except (OSError, ValueError):
        raise RemoteError("The local attachment no longer exists.", "not_found") from None
    state = (Path(os.getenv("BEEPERD_HOME") or home / "beeperd") / "state").resolve()
    reason = upload_refusal(local, state)
    if reason:
        raise RemoteError("Attachment refused because " + reason + ".", "refused")
    if not stat.S_ISREG(original.st_mode):
        raise RemoteError("The attachment must be a regular file.", "bad_argument")
    try:
        fd = os.open(local, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        raise RemoteError("The local attachment could not be opened.", "not_found") from None
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        if (not stat.S_ISREG(info.st_mode) or (info.st_ino, info.st_dev) != (original.st_ino, original.st_dev)):
            raise RemoteError("The attachment changed while opening it.", "refused")
        if not info.st_size:
            raise RemoteError("The attachment is empty.", "bad_argument")
        if info.st_size > MAX_UPLOAD:
            raise RemoteError("The attachment exceeds 50 MiB.", "too_large")
        name = args.get("filename")
        name = safe_filename(name if isinstance(name, str) and name.strip() else local.name, "file")
        mime = args.get("content_type")
        mime = (mime.strip() if isinstance(mime, str) and "/" in mime else
                TYPES.get(name.lower().rsplit(".", 1)[-1], "application/octet-stream"))
        if "\r" in mime or "\n" in mime:
            raise RemoteError("Invalid content_type.", "bad_argument")
        hash_ = hashlib.sha256()
        deadline = time.monotonic() + 90

        def stream():
            remaining = info.st_size
            while remaining:
                chunk = file.read(min(256 * 1024, remaining))
                if not chunk or time.monotonic() >= deadline:
                    raise RemoteError("The local attachment changed or upload timed out.")
                remaining -= len(chunk)
                hash_.update(chunk)
                yield chunk

        with endpoint.request("/media/uploads", body=stream(), timeout=90, headers={
            "Content-Length": str(info.st_size), "Content-Type": mime, "X-Beeper-Filename": quote(name, safe=""),
        }) as response:
            receipt = json_record(b"".join(chunks(response, MAX_JSON, deadline)))
        if (not isinstance(receipt.get("upload_id"), str) or not receipt["upload_id"]
                or receipt.get("bytes") != info.st_size or receipt.get("sha256") != hash_.hexdigest()):
            raise RemoteError("Remote Beeper did not verify the uploaded attachment.")
    remote = {key: value for key, value in args.items() if key != "path"}
    return {**remote, "upload_id": receipt["upload_id"], "filename": name, "content_type": mime}, str(local)


def download(endpoint, home, args, receipt):
    id_, grant, expires, name, size, sha = (
        receipt.get(key) for key in ("download_id", "download_grant", "grant_expires_at", "filename", "bytes", "sha256")
    )
    if (not isinstance(id_, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", id_)
            or not isinstance(grant, str) or not grant or "\n" in grant or "\r" in grant
            or type(expires) is not int or expires <= time.time() * 1000
            or not isinstance(name, str) or type(size) is not int or not 0 <= size <= MAX_DOWNLOAD
            or not isinstance(sha, str) or not re.fullmatch(r"[a-f0-9]{64}", sha)
            or any(receipt.get(key) != args.get(key) for key in ("room_id", "event_id"))):
        raise RemoteError("Invalid or expired Beeper download receipt.")
    name = safe_filename(name, "attachment").encode()[-240:].decode("utf8", errors="ignore")
    if name in ("", ".", ".."):
        name = "attachment"
    deadline = time.monotonic() + 90
    directory = None
    try:
        with endpoint.request("/media/downloads/" + id_, timeout=90,
                              headers={"X-Beeper-Download-Grant": grant}) as response:
            declared = response.headers.get("Content-Length")
            if declared is not None and declared != str(size):
                raise RemoteError("Attachment length does not match the receipt.")
            downloads = home / "beeper-downloads"
            downloads.mkdir(mode=0o700, parents=True, exist_ok=True)
            directory = Path(tempfile.mkdtemp(prefix="attachment-", dir=downloads))
            partial = directory / ".partial"
            hash_ = hashlib.sha256()
            count = 0
            with os.fdopen(os.open(partial, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as file:
                for chunk in chunks(response, size, deadline):
                    count += len(chunk)
                    hash_.update(chunk)
                    file.write(chunk)
            if count != size or hash_.hexdigest() != sha:
                raise RemoteError("Attachment failed SHA-256 or length verification.")
            destination = directory / name
            partial.rename(destination)
    except BaseException:
        if directory:
            shutil.rmtree(directory)
        raise
    private = ("download_id", "download_grant", "grant_expires_at", "filename", "note")
    public = {key: value for key, value in receipt.items() if key not in private}
    return {**public, "filename": name, "path": str(destination), "note": "Saved to a private local file."}
