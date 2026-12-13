#!/usr/bin/env python3
"""One-shot file helper for pi-remote-call. Standard library only."""

from contextlib import contextmanager
import difflib
import time
import hashlib
import json
import os
import re
import stat
import sys
import tempfile

MAX_EDIT_BYTES = 8 * 1024 * 1024
MAX_LINES = 2000
MAX_BYTES = 50 * 1024


class HelperError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


def normalize_to_lf(text):
    return text.replace("\r\n", "\n").replace("\r", "\n")


def apply_exact_edits(content, edits, path):
    replacements = []
    for edit_index, edit in enumerate(edits):
        old_text = normalize_to_lf(edit["oldText"])
        new_text = normalize_to_lf(edit["newText"])
        if not old_text:
            raise HelperError("E_EDIT", "edits[%d].oldText must not be empty in %s" % (edit_index, path))
        match_index = content.find(old_text)
        if match_index < 0:
            raise HelperError(
                "E_EDIT",
                "Could not find edits[%d].oldText in %s. Match the original file exactly." % (edit_index, path),
            )
        second = content.find(old_text, match_index + 1)
        if second >= 0:
            raise HelperError(
                "E_EDIT",
                "edits[%d].oldText is not unique in %s; found at least two matches (first lines %d and %d)." % (edit_index, path, content.count("\n", 0, match_index)+1, content.count("\n", 0, second)+1),
            )
        replacements.append(
            {
                "editIndex": edit_index,
                "matchIndex": match_index,
                "matchLength": len(old_text),
                "newText": new_text,
            }
        )

    replacements.sort(key=lambda item: item["matchIndex"])
    for index in range(1, len(replacements)):
        previous = replacements[index - 1]
        current = replacements[index]
        if previous["matchIndex"] + previous["matchLength"] > current["matchIndex"]:
            raise HelperError(
                "E_EDIT",
                "edits[%d] and edits[%d] overlap in %s. Merge them into one edit."
                % (previous["editIndex"], current["editIndex"], path),
            )

    result = content
    for replacement in reversed(replacements):
        start = replacement["matchIndex"]
        result = result[:start] + replacement["newText"] + result[start + replacement["matchLength"]:]
    if result == content:
        raise HelperError("E_EDIT", "No changes would be made to %s." % path)
    return content, result, replacements


def line_ending_at(content, offset):
    line_feed = content.find("\n", offset)
    if line_feed == -1:
        line_feed = content.rfind("\n", 0, offset)
    if line_feed == -1:
        return "\r" if "\r" in content else "\n"
    return "\r\n" if line_feed > 0 and content[line_feed - 1] == "\r" else "\n"


def original_offset(content, normalized_offset):
    original = 0
    normalized = 0
    while normalized < normalized_offset and original < len(content):
        if content.startswith("\r\n", original):
            original += 2
        else:
            original += 1
        normalized += 1
    return original


def apply_replacements_to_original(original, replacements):
    parts = []
    position = 0
    for replacement in replacements:
        start = original_offset(original, replacement["matchIndex"])
        end = original_offset(original, replacement["matchIndex"] + replacement["matchLength"])
        parts.append(original[position:start])
        ending = line_ending_at(original, start)
        new_text = replacement["newText"]
        parts.append(new_text if ending == "\n" else new_text.replace("\n", ending))
        position = end
    parts.append(original[position:])
    return "".join(parts)


def line_count(text):
    return text.count("\n") + 1


def generate_edit_details(path, old_content, new_content):
    diff_lines = list(
        difflib.unified_diff(
            old_content.splitlines(),
            new_content.splitlines(),
            fromfile=path,
            tofile=path,
            n=4,
            lineterm="",
        )
    )
    patch = "\n".join(diff_lines) + "\n"
    width = len(str(max(line_count(old_content), line_count(new_content))))
    output = []
    first_changed_line = None
    old_line = 0
    new_line = 0
    in_hunk = False

    for line in diff_lines:
        if line.startswith("@@"):
            match = re.match(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@", line)
            if not match:
                raise HelperError("E_REMOTE_HELPER", "Could not parse generated diff hunk")
            if in_hunk:
                output.append(" %s ..." % (" " * width))
            old_line = max(1, int(match.group(1)))
            new_line = max(1, int(match.group(2)))
            in_hunk = True
            continue
        if not in_hunk or not line:
            continue
        marker = line[0]
        text = line[1:]
        if marker in "+-" and first_changed_line is None:
            first_changed_line = new_line
        if marker == "+":
            output.append("+%s %s" % (str(new_line).rjust(width), text))
            new_line += 1
        elif marker == "-":
            output.append("-%s %s" % (str(old_line).rjust(width), text))
            old_line += 1
        elif marker == " ":
            output.append(" %s %s" % (str(old_line).rjust(width), text))
            old_line += 1
            new_line += 1

    details = {"diff": "\n".join(output), "patch": patch}
    if first_changed_line is not None:
        details["firstChangedLine"] = first_changed_line
    return details


def utf8_prefix(text, byte_limit):
    return text.encode("utf-8")[:byte_limit].decode("utf-8", "replace")


def anchor_page(request, data=None, digest=None):
    if data is None:
        with open(request["path"], "rb") as source:
            data = source.read(MAX_EDIT_BYTES + 1)
    if len(data) > MAX_EDIT_BYTES:
        raise HelperError("E_REMOTE_SIZE", "Edit input exceeds 8 MiB")
    if b"\0" in data:
        raise HelperError("E_REMOTE_ENCODING", "Expected UTF-8 text")
    try:
        data.decode("utf8")
    except UnicodeDecodeError:
        raise HelperError("E_REMOTE_ENCODING", "Expected UTF-8 text")
    start = 3 if data.startswith(b"\xef\xbb\xbf") else 0
    offset = request.get("offset", 1)
    digest = digest or hashlib.sha256(data).hexdigest()
    if "match" in request:
        needle = request["match"].encode("utf8")
        pages, remaining, last = [], 32768, 0
        context = request.get("context", 2)
        limit = min(request.get("limit", 20), 100)
        cursor, number = start, 1
        while cursor < len(data):
            lf = data.find(b"\n", cursor)
            end = len(data) if lf < 0 else lf + 1
            if number >= offset and number > last and data.find(needle, cursor, end) >= 0:
                if len(pages) >= limit:
                    return {"pages": pages, "next": number}
                begin = max(last + 1, number - context, 1)
                left, right = cursor, end
                for _ in range(number - begin):
                    left = max(start, data.rfind(b"\n", start, left - 1) + 1)
                for _ in range(context):
                    if right >= len(data):
                        break
                    nxt = data.find(b"\n", right)
                    right = len(data) if nxt < 0 else nxt + 1
                if right - left > remaining:
                    if pages:
                        return {"pages": pages, "next": number}
                    if end - cursor > remaining:
                        raise HelperError("E_REMOTE_SIZE", "Matching line exceeds 32 KiB")
                    left, right, begin = cursor, end, number
                raw = data[left:right]
                pages.append({"offset": begin, "start": left, "hash": digest, "raw": raw.decode("utf8"),
                              "previousEnding": "" if begin == 1 else ("\r\n" if data[left-2:left] == b"\r\n" else "\n"), "more": False})
                last = begin + raw.count(b"\n") - int(raw.endswith(b"\n"))
                remaining -= len(raw)
            cursor, number = end, number + 1
        return {"pages": pages}
    for _ in range(offset - 1):
        start = data.find(b"\n", start) + 1
        if start == 0 or start >= len(data):
            raise HelperError("E_REMOTE_HELPER", "Offset beyond EOF")
    end = start
    for _ in range(min(MAX_LINES, request.get("limit", MAX_LINES))):
        if end == len(data):
            break
        lf = data.find(b"\n", end)
        after = len(data) if lf < 0 else lf + 1
        if after - start > 32768:
            break
        end = after
    if end == start and start < len(data):
        raise HelperError("E_REMOTE_SIZE", "Line exceeds 32 KiB anchor limit")
    previous = "" if offset == 1 else ("\r\n" if data[start-2:start] == b"\r\n" else "\n")
    return {"hash": digest, "start": start,
            "raw": data[start:end].decode("utf8"), "previousEnding": previous, "more": end < len(data)}


def seek_tail(source, count):
    # Read at most 64 KiB backwards at a time. A terminal LF is not a new row.
    end = source.seek(0, os.SEEK_END)
    if not end:
        return
    source.seek(end - 1)
    if source.read(1) == b"\n":
        end -= 1
    while end:
        start = max(0, end - 65536)
        source.seek(start)
        block = source.read(end - start)
        cursor = len(block)
        while count:
            cursor = block.rfind(b"\n", 0, cursor)
            if cursor < 0:
                break
            count -= 1
        if not count:
            source.seek(start + cursor + 1)
            return
        end = start
    source.seek(0)


def bounded_lines(source):
    while True:
        chunk = source.readline(MAX_BYTES + 1)
        if not chunk:
            return
        prefix = chunk
        length = len(chunk)
        while len(chunk) == MAX_BYTES + 1 and not chunk.endswith(b"\n"):
            chunk = source.readline(MAX_BYTES + 1)
            length += len(chunk)
        newline = chunk.endswith(b"\n")
        if prefix.endswith(b"\n"):
            prefix = prefix[:-1]
        yield prefix, length - int(newline), newline


def log_page(request):
    prior = request.get("log") or {}
    with open(request["path"], "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode):
            raise HelperError("E_REMOTE_METADATA", "Cursor requires a regular file")
        identity = "%s:%s" % (st.st_dev, st.st_ino)
        start = prior.get("position", 0)
        def signature(position):
            size = min(position, 256)
            f.seek(position - size)
            return hashlib.sha256(f.read(size)).hexdigest()
        reset = bool(prior and (prior["id"] != identity or start > st.st_size or signature(start) != prior["signature"]))
        if not prior:
            seek_tail(f, request.get("tail", 100))
            start = f.tell()
        elif reset:
            start = 0
        f.seek(start)
        raw = f.read(MAX_BYTES)
        import codecs
        try:
            content, used = codecs.utf_8_decode(raw, "strict", False)
        except UnicodeDecodeError:
            raise HelperError("E_REMOTE_ENCODING", "Expected UTF-8 log")
        pos = start + used
        return {"content": content, "reset": reset, "more": pos < st.st_size,
                "cursor": {"id": identity, "position": pos, "signature": signature(pos)}}


def read_operation(request):
    if "log" in request:
        return log_page(request)
    if request.get("anchors") or request.get("match"):
        return anchor_page(request)
    path = request["path"]
    offset = request.get("offset")
    limit = request.get("limit")
    fast = request.get("fast")
    if fast is None and not request.get("tail"):
        size = os.stat(path).st_size
        fast = size > 16 * 1024 * 1024 or (size >= 1024 * 1024 and limit is not None)
    if fast:
        limit = min(limit or MAX_LINES, MAX_LINES)
    start = max(0, offset - 1) if offset is not None else 0
    end = start + limit if limit is not None else None

    selected_lines = 0
    selected_bytes = 0
    first_line_bytes = 0
    last_line_empty = True
    stored_lines = []
    stored_bytes = 0
    storing = True
    actual_lines = 0
    last_had_newline = False

    def consider(line_number, text, raw_bytes=0):
        nonlocal selected_lines, selected_bytes, first_line_bytes, last_line_empty
        nonlocal stored_bytes, storing
        index = line_number - 1
        if index < start or (end is not None and index >= end):
            return

        selected_lines += 1
        encoded = text.encode("utf-8")
        line_bytes = max(raw_bytes, len(encoded))
        if selected_lines > 1:
            selected_bytes += 1
        selected_bytes += line_bytes
        if selected_lines == 1:
            first_line_bytes = line_bytes
        last_line_empty = len(text) == 0

        if not storing:
            return
        if selected_lines == 1 and line_bytes > MAX_BYTES:
            storing = False
            return
        if len(stored_lines) >= MAX_LINES + 1:
            storing = False
            return

        separator = 1 if stored_lines else 0
        available = MAX_BYTES - stored_bytes - separator
        if line_bytes <= available:
            stored_lines.append(text)
            stored_bytes += separator + line_bytes
            if len(stored_lines) > MAX_LINES:
                storing = False
            return

        needed = max(0, available) + 1
        prefix = utf8_prefix(text, needed)
        stored_lines.append(prefix)
        stored_bytes += separator + len(prefix.encode("utf-8"))
        storing = False

    with open(path, "rb") as source:
        if request.get("tail"):
            seek_tail(source, request["tail"])
        for raw, raw_bytes, last_had_newline in bounded_lines(source):
            actual_lines += 1
            if actual_lines > start and (end is None or actual_lines <= end):
                consider(actual_lines, raw.decode("utf-8", "replace"), raw_bytes)
            # A newline implies another logical line (possibly empty at EOF).
            if fast and (actual_lines >= end or not storing):
                break

    total_file_lines = actual_lines
    if actual_lines == 0 or last_had_newline:
        total_file_lines += 1
        consider(total_file_lines, "")

    return {
        "content": "\n".join(stored_lines),
        "totalFileLines": total_file_lines,
        "partial": bool(fast) and last_had_newline and (actual_lines >= end or not storing),
        "selectedLines": selected_lines,
        "selectedBytes": selected_bytes,
        "firstLineBytes": first_line_bytes,
        "lastLineEmpty": last_line_empty,
    }


def resolve_target(path):
    return os.path.realpath(path) if os.path.islink(path) else path


def stat_signature(value):
    return (
        value.st_dev,
        value.st_ino,
        stat.S_IMODE(value.st_mode),
        value.st_uid,
        value.st_gid,
        value.st_nlink,
        value.st_size,
        value.st_mtime_ns,
    )


def validate_existing_file(path, value):
    if not stat.S_ISREG(value.st_mode):
        raise HelperError("E_REMOTE_METADATA", "Refusing to replace a non-regular file: %s" % path)
    if sys.platform == "darwin" and getattr(value, "st_flags", 0):
        raise HelperError("E_REMOTE_METADATA", "Refusing to replace a file with BSD flags: %s" % path)
    if value.st_nlink > 1:
        raise HelperError(
            "E_REMOTE_METADATA",
            "Refusing atomic replacement of a hard-linked file: %s. Its other links would retain old content." % path,
        )
    if stat.S_IMODE(value.st_mode) & 0o7000:
        raise HelperError(
            "E_REMOTE_METADATA",
            "Refusing to replace a file with setuid/setgid/sticky mode bits: %s" % path,
        )


def hash_file(path):
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        while True:
            chunk = source.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def copy_xattrs(source, destination):
    if sys.platform == "darwin":
        # macOS Python may lack os.*xattr. Copy only ACLs and attributes,
        # never data or stale timestamps, using the system copyfile(3).
        import ctypes
        copyfile = ctypes.CDLL(None, use_errno=True).copyfile
        copyfile.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_uint32]
        if copyfile(os.fsencode(source), os.fsencode(destination), None, (1 << 0) | (1 << 2)):
            raise HelperError("E_REMOTE_METADATA", "Cannot copy macOS metadata: " + os.strerror(ctypes.get_errno()))
        return
    if not hasattr(os, "listxattr"):
        return
    for name in os.listxattr(source):
        value = os.getxattr(source, name)
        try:
            os.setxattr(destination, name, value)
        except OSError as error:
            raise HelperError(
                "E_REMOTE_METADATA",
                "Could not preserve extended attribute %s on %s: %s" % (name, source, error),
            )


def atomic_write(path, data, expected_hash=None, expected_stat=None, create_only=False):
    parent = os.path.dirname(path) or "."
    os.makedirs(parent, exist_ok=True)
    exists = os.path.exists(path)
    if create_only and exists:
        raise HelperError("E_REMOTE_FILE_CHANGED", "Target already exists: " + path)
    original_stat = os.stat(path) if exists else None
    if exists and expected_hash is None:
        validate_existing_file(path, original_stat)
        expected_hash, expected_stat = hash_file(path), original_stat
    if original_stat is not None:
        validate_existing_file(path, original_stat)

    descriptor = None
    temporary = None
    try:
        descriptor, temporary = tempfile.mkstemp(prefix=".pi-remote-call-", dir=parent)
        with os.fdopen(descriptor, "wb") as output:
            descriptor = None
            if original_stat is not None:
                current = os.fstat(output.fileno())
                if current.st_uid != original_stat.st_uid or current.st_gid != original_stat.st_gid:
                    try:
                        os.fchown(output.fileno(), original_stat.st_uid, original_stat.st_gid)
                    except OSError as error:
                        raise HelperError(
                            "E_REMOTE_METADATA",
                            "Could not preserve owner/group for %s: %s" % (path, error),
                        )
                os.chmod(temporary, stat.S_IMODE(original_stat.st_mode))
            output.write(data)
            output.flush()
            if original_stat is not None:
                copy_xattrs(path, temporary)
            os.fsync(output.fileno())

        if expected_hash is not None:
            if os.path.islink(path):
                raise HelperError("E_REMOTE_FILE_CHANGED", "The file changed into a symbolic link during editing: %s" % path)
            current_stat = os.stat(path)
            validate_existing_file(path, current_stat)
            if expected_stat is not None and stat_signature(current_stat) != stat_signature(expected_stat):
                raise HelperError(
                    "E_REMOTE_FILE_CHANGED",
                    "The file changed after it was read: %s. No changes were written; read it again and retry." % path,
                )
            if hash_file(path) != expected_hash:
                raise HelperError(
                    "E_REMOTE_FILE_CHANGED",
                    "The file changed after it was read: %s. No changes were written; read it again and retry." % path,
                )

        if not exists and expected_hash is None:
            try:
                os.link(temporary, path)
            except FileExistsError:
                raise HelperError("E_REMOTE_FILE_CHANGED", "Target appeared during write: " + path)
        else:
            os.replace(temporary, path)
            temporary = None
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if temporary is not None:
            try:
                os.unlink(temporary)
            except OSError:
                pass


def acquire_lock(lock):
    # The kernel releases flock on death. Only recover marked Python locks;
    # never steal an SFTP writer's, an older client's or an unknown lock.
    flags = os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    marker = b"pi-remote-call:flock:1"
    try:
        fd = os.open(lock, flags | os.O_CREAT | os.O_EXCL, 0o600)
        fresh = True
    except FileExistsError:
        if os.name != "posix" or not stat.S_ISREG(os.lstat(lock).st_mode):
            raise HelperError("E_REMOTE_FILE_CHANGED", "Concurrent write or stale lock: " + lock)
        fd = os.open(lock, flags | os.O_NONBLOCK)
        fresh = False
    try:
        if os.name == "posix":
            import fcntl
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise HelperError("E_REMOTE_FILE_CHANGED", "Concurrent write: " + lock)
            info = os.fstat(fd)
            if not os.path.samestat(info, os.lstat(lock)):
                raise HelperError("E_REMOTE_FILE_CHANGED", "Lock changed during acquisition: " + lock)
            if not fresh and (info.st_nlink != 1 or info.st_uid != os.geteuid() or
                              os.read(fd, 128) != marker):
                raise HelperError("E_REMOTE_FILE_CHANGED", "Concurrent write or unknown lock: " + lock)
            if fresh:
                os.write(fd, marker)
        return fd
    except BaseException:
        os.close(fd)
        raise


@contextmanager
def mutation_lock(path):
    # Match the SFTP guard, including when two aliases share the same directory.
    digest = hashlib.sha256(os.fsencode(os.path.basename(path))).hexdigest()
    lock = os.path.join(os.path.dirname(path), ".pi-remote-call-" + digest + ".lock")
    descriptor = acquire_lock(lock)
    try:
        yield
    finally:
        try:
            if os.name != "posix":
                os.close(descriptor)
                descriptor = None
            if descriptor is None or os.path.samestat(os.fstat(descriptor), os.lstat(lock)):
                os.unlink(lock)
        except OSError:
            pass
        finally:
            if descriptor is not None:
                os.close(descriptor)


def write_operation(request):
    path = request["path"]
    atomic_write(path, request["content"].encode("utf-8"), create_only=request.get("createOnly", False))
    return {"path": path}


def edit_operation(request):
    path = resolve_target(request["path"])
    original_stat = os.stat(path)
    validate_existing_file(path, original_stat)
    with open(path, "rb") as source:
        raw = source.read(MAX_EDIT_BYTES + 1)
    if len(raw) > MAX_EDIT_BYTES:
        raise HelperError("E_REMOTE_SIZE", "Edit input exceeds 8 MiB: " + path)

    original_hash = hashlib.sha256(raw).hexdigest()
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise HelperError("E_REMOTE_ENCODING", "Cannot edit non-UTF-8 file: " + path)
    if "patch" in request:
        patch = request["patch"]
        if original_hash != patch["hash"]:
            raise HelperError("E_REMOTE_FILE_CHANGED", "[E_STALE_ANCHOR] File changed. Retry remote_read with anchors:true.")
        chunks, cursor = [], 0
        spans = patch["spans"]
        if not 1 <= len(spans) <= 64 or b"\0" in raw:
            raise HelperError("E_EDIT", "Invalid anchor count or binary file")
        for span in spans:
            start, end = span["start"], span["end"]
            if not cursor <= start <= end <= len(raw) or "\0" in span["replacement"]:
                raise HelperError("E_EDIT", "Invalid anchor span")
            chunks.extend((raw[cursor:start], span["replacement"].encode("utf8")))
            cursor = end
        chunks.append(raw[cursor:])
        updated = b"".join(chunks)
        if updated == raw or len(updated) > MAX_EDIT_BYTES:
            raise HelperError("E_EDIT", "No changes or edit exceeds 8 MiB")
        updated.decode("utf8")
        atomic_write(path, updated, original_hash, original_stat)
        return {"hash": hashlib.sha256(updated).hexdigest()}
    bom = "\ufeff" if text.startswith("\ufeff") else ""
    original = text[1:] if bom else text
    display_path = request.get("displayPath", request["path"])
    base_content, new_content, replacements = apply_exact_edits(normalize_to_lf(original), request["edits"], display_path)
    details = generate_edit_details(display_path, base_content, new_content)
    final_content = bom + (new_content if original == base_content else apply_replacements_to_original(original, replacements))
    updated = final_content.encode("utf-8")
    result = {"details": details}
    if request.get("feedback") and len(updated) <= MAX_EDIT_BYTES and b"\0" not in raw + updated:
        digest = hashlib.sha256(updated).hexdigest()
        prefix = 0
        while prefix + 4096 <= min(len(raw), len(updated)) and raw[prefix:prefix+4096] == updated[prefix:prefix+4096]:
            prefix += 4096
        while prefix and prefix < len(raw) and raw[prefix] & 192 == 128:
            prefix -= 1
        result["hash"] = digest
        suffix = 0
        while suffix + 4096 <= min(len(raw), len(updated)) - prefix and raw[len(raw)-suffix-4096:len(raw)-suffix] == updated[len(updated)-suffix-4096:len(updated)-suffix]:
            suffix += 4096
        while suffix and raw[len(raw)-suffix] & 192 == 128:
            suffix -= 1
        if len(raw) - prefix - suffix <= 262144:
            result["inverse"] = {"hash": digest, "spans": [{"start": prefix, "end": len(updated)-suffix, "replacement": raw[prefix:len(raw)-suffix].decode("utf8")}]}
        if "returnContext" in request:
            context = request["returnContext"]
            line = max(1, details.get("firstChangedLine", 1) - context)
            try:
                result["page"] = dict(anchor_page({"offset": line, "limit": 2 * context + 1}, updated, digest), offset=line)
            except HelperError:
                pass
    atomic_write(path, updated, original_hash, original_stat)
    return result


def handle(request):
    operation = request.get("operation")
    if operation == "read":
        return read_operation(request)
    if operation in ("write", "edit"):
        if request.get("createOnly") and os.path.lexists(request["path"]):
            raise HelperError("E_REMOTE_FILE_CHANGED", "Target already exists")
        path = request["path"] if request.get("createOnly") else resolve_target(request["path"])
        if operation == "write":
            os.makedirs(os.path.dirname(path) or ".", exist_ok=True)
        with mutation_lock(path):
            if os.path.islink(path):
                raise HelperError("E_REMOTE_FILE_CHANGED", "Target became a symlink: " + path)
            locked = dict(request, path=path)
            return write_operation(locked) if operation == "write" else edit_operation(locked)
    raise HelperError("E_REMOTE_HELPER", "Unknown helper operation: %s" % operation)


def clean_cache(script):
    # Bounded, best-effort maintenance. Never follow links or touch unrelated files.
    pattern = re.compile(r"helper-v[0-9]+-([a-f0-9]{64})\.py")
    directory, active = os.path.split(script)
    if not pattern.fullmatch(active) or os.path.basename(directory) != "pi-remote-call":
        return
    cutoff = time.time() - 30 * 86400
    try:
        with os.scandir(directory) as entries:
            for index, entry in enumerate(entries):
                if index >= 128:
                    break
                match = pattern.fullmatch(entry.name)
                if not match or entry.name == active:
                    continue
                info = entry.stat(follow_symlinks=False)
                if (stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and info.st_nlink == 1
                        and info.st_mtime < cutoff and info.st_size < 1024 * 1024
                        and hash_file(entry.path) == match.group(1)):
                    os.unlink(entry.path)
    except OSError:
        pass


def main():
    try:
        if sys.argv[1] == "-":
            request = json.loads(sys.stdin.buffer.readline())
        else:
            with open(sys.argv[1], "r", encoding="utf-8") as request_file:
                request = json.load(request_file)
        if request.pop("cleanCache", False):
            clean_cache(sys.argv[0])
        result = handle(request)
        response = {"ok": True, "result": result}
        status = 0
    except HelperError as error:
        response = {"ok": False, "error": {"code": error.code, "message": error.message}}
        status = 1
    except Exception as error:
        response = {
            "ok": False,
            "error": {"code": "E_REMOTE_HELPER", "message": "%s: %s" % (type(error).__name__, error)},
        }
        status = 1
    sys.stdout.write(json.dumps(response, ensure_ascii=True, separators=(",", ":")))
    sys.stdout.write("\n")
    return status


if __name__ == "__main__":
    sys.exit(main())
