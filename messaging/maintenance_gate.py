"""Same-user cross-process admission protocol shared with terminal/maintenance-gate.cjs."""
import json
import os
import stat
import time
import uuid
from contextlib import contextmanager
from pathlib import Path


class MaintenanceBlocked(RuntimeError):
    pass


def _present(file):
    try:
        file.lstat()
        return True
    except FileNotFoundError:
        return False


def _trusted(directory):
    st = directory.lstat()
    if not stat.S_ISDIR(st.st_mode) or directory.is_symlink() or directory.resolve() != directory:
        raise MaintenanceBlocked('MAINTENANCE_PATH_UNTRUSTED')
    if getattr(st, 'st_file_attributes', 0) & 0x400:
        raise MaintenanceBlocked('MAINTENANCE_PATH_UNTRUSTED')


@contextmanager
def admission():
    configured = os.environ.get('MCPGO_MAINTENANCE_ROOT')
    if not configured:
        yield
        return
    root = Path(configured)
    claim = None
    created = False
    try:
        if not root.is_absolute():
            raise MaintenanceBlocked('MAINTENANCE_PATH_UNTRUSTED')
        _trusted(root)
        claims = root / 'claims'
        _trusted(claims)
        marker = root / 'maintenance.json'
        if _present(marker):
            raise MaintenanceBlocked('MAINTENANCE_ACTIVE')
        ident = str(uuid.uuid4())
        claim = claims / (ident + '.json')
        with claim.open('x', encoding='utf8') as f:
            created = True
            json.dump({'version': 1, 'id': ident, 'pid': os.getpid(),
                       'service': 'messaging', 'time': int(time.time() * 1000)}, f)
            f.flush()
            os.fsync(f.fileno())
        if _present(marker):
            raise MaintenanceBlocked('MAINTENANCE_ACTIVE')
    except (OSError, ValueError, MaintenanceBlocked) as exc:
        # Keep a partial/uncertain claim rather than clearing it by PID or age.
        if created and isinstance(exc, MaintenanceBlocked) and str(exc) == 'MAINTENANCE_ACTIVE':
            claim.unlink()
        raise MaintenanceBlocked('MAINTENANCE_ACTIVE_OR_UNKNOWN') from exc
    try:
        yield
    finally:
        _trusted(root)
        _trusted(claims)
        if claim.is_symlink() or not stat.S_ISREG(claim.lstat().st_mode):
            raise MaintenanceBlocked('MAINTENANCE_CLAIM_UNKNOWN')
        saved = json.loads(claim.read_text(encoding='utf8'))
        if saved.get('id') != ident or saved.get('pid') != os.getpid():
            raise MaintenanceBlocked('MAINTENANCE_CLAIM_UNKNOWN')
        claim.unlink()
