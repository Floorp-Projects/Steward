"""Verify an independently pinned receiver ZIP and its fresh extraction offline."""
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import re
import sys
from zipfile import ZipFile, BadZipFile


def verify(data: bytes, digest: str, revision: str, directory: Path):
    # Do not open an archive until the independently supplied digest matches.
    if sha256(data).hexdigest() != digest or not re.fullmatch("[0-9a-f]{40}", revision):
        raise ValueError("Invalid archive or revision")
    with ZipFile(BytesIO(data)) as bundle:
        names = bundle.namelist()
        files = set(names)
        if len(files) != len(names) or not {"REVISION", "SHA256SUMS", "deno.json"} <= files:
            raise ValueError("Unexpected file list")
        if bundle.read("REVISION") != (revision + "\n").encode():
            raise ValueError("Wrong revision")
        expected = "".join(
            f"{sha256(bundle.read(name)).hexdigest()}  {name}\n"
            for name in sorted(files - {"SHA256SUMS"})
        )
        if bundle.read("SHA256SUMS") != expected.encode():
            raise ValueError("Manifest mismatch")
        if directory.is_symlink() or not directory.is_dir():
            raise ValueError("Expected a fresh extraction directory")
        actual = set()
        pending = list(directory.iterdir())
        while pending:
            path = pending.pop()
            if path.is_symlink() or path.resolve() != directory.resolve() / path.relative_to(directory):
                raise ValueError("Unexpected link")
            if path.is_dir():
                prefix = path.relative_to(directory).as_posix() + "/"
                if not any(name.startswith(prefix) for name in files):
                    raise ValueError("Unexpected directory")
                pending.extend(path.iterdir())
                continue
            name = path.relative_to(directory).as_posix()
            if name not in files or not path.is_file() or path.read_bytes() != bundle.read(name):
                raise ValueError("Unexpected extracted file")
            actual.add(name)
        if actual != files:
            raise ValueError("Incomplete extraction")


if __name__ == "__main__":
    if len(sys.argv) != 5:
        raise SystemExit("Usage: verify_receiver.py ZIP SHA256 FULL_COMMIT FRESH_DIRECTORY")
    try:
        verify(Path(sys.argv[1]).read_bytes(), sys.argv[2], sys.argv[3], Path(sys.argv[4]))
    except (OSError, ValueError, RuntimeError, BadZipFile, EOFError):
        raise SystemExit("Receiver verification failed. Keep intake stopped.") from None
    print("Receiver archive, revision and extracted files verified")
