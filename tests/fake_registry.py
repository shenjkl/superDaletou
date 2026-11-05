"""File-backed stand-in for the current-user Windows Run key used by browser tests.

Real Chrome acceptance of the logon-startup write drives `/api/autostart` through the
product panel. The browser process must not create, modify or delete the actual
HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run value, so the server is started
with this stand-in installed as `dlt.autostart._registry`. State lives in a JSON sidecar
so it survives a LocalServer process restart the same way the real registry does.

Two sidecar flags reproduce two different startup failures:

``"blind": true`` makes every read and write raise ``PermissionError``, so the product
reports ``unavailable`` and saves nothing. ``"blind_observe": true``
only fails reads made through a query-only handle, which is how a real instance can apply
the change and then fail the confirming read; that is the "结果无法核验" path the logon
startup write must survive.
"""
import json
import os
from pathlib import Path
import tempfile

KEY_PATH = 'Software\\Microsoft\\Windows\\CurrentVersion\\Run'
VALUE_NAME = 'DaletouResearchLocal'


class _Key:
    def __init__(self, query_only):
        self.query_only = query_only

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


EMPTY = {'exists': False, 'entry': None, 'writes': 0, 'blind': False, 'blind_observe': False}


class FileRegistry:
    HKEY_CURRENT_USER = 'HKCU'
    KEY_QUERY_VALUE = 1
    KEY_SET_VALUE = 2
    REG_SZ = 1

    def __init__(self, state_path):
        self.state_path = Path(state_path)

    def _raw(self):
        try:
            with open(self.state_path, encoding='utf-8') as handle:
                return json.load(handle)
        except FileNotFoundError:
            return dict(EMPTY)
        except ValueError as exc:
            raise PermissionError('登录启动状态无法读取') from exc

    def _blind_read(self, key):
        return key is not None and key.query_only and bool(self._raw().get('blind_observe'))

    def _state(self):
        state = self._raw()
        if state.get('blind'):
            raise PermissionError('登录启动状态无法读取')
        return state

    def _save(self, state):
        if state.get('blind'):
            raise PermissionError('登录启动设置未保存')
        descriptor, temporary = tempfile.mkstemp(dir=str(self.state_path.parent), prefix='.registry-')
        try:
            with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:
                json.dump(state, handle)
            os.replace(temporary, str(self.state_path))
        finally:
            Path(temporary).unlink(missing_ok=True)

    def OpenKey(self, root, path, reserved, access):
        if root != self.HKEY_CURRENT_USER or path != KEY_PATH:
            raise FileNotFoundError(path)
        key = _Key(not access & self.KEY_SET_VALUE)
        if self._blind_read(key):
            raise PermissionError('登录启动状态无法读取')
        if not self._state()['exists']:
            raise FileNotFoundError(path)
        return key

    def CreateKeyEx(self, root, path, reserved, access):
        if root != self.HKEY_CURRENT_USER or path != KEY_PATH:
            raise FileNotFoundError(path)
        key = _Key(not access & self.KEY_SET_VALUE)
        if self._blind_read(key):
            raise PermissionError('登录启动状态无法读取')
        state = self._state()
        state['exists'] = True
        self._save(state)
        return key

    def QueryValueEx(self, key, name):
        if self._blind_read(key):
            raise PermissionError('登录启动状态无法读取')
        if name != VALUE_NAME:
            raise FileNotFoundError(name)
        entry = self._state()['entry']
        if entry is None:
            raise FileNotFoundError(name)
        return tuple(entry)

    def SetValueEx(self, key, name, reserved, kind, value):
        if name != VALUE_NAME:
            raise FileNotFoundError(name)
        state = self._state()
        state['entry'] = [value, kind]
        state['writes'] += 1
        self._save(state)

    def DeleteValue(self, key, name):
        if name != VALUE_NAME:
            raise FileNotFoundError(name)
        state = self._state()
        state['entry'] = None
        state['writes'] += 1
        self._save(state)


def read_state(state_path):
    try:
        with open(state_path, encoding='utf-8') as handle:
            return json.load(handle)
    except FileNotFoundError:
        return dict(EMPTY)


def write_state(state_path, state):
    with open(state_path, 'w', encoding='utf-8') as handle:
        json.dump(state, handle)


def apply_server_patch(state_path):
    """Install the stand-in registry into the running server process."""
    import dlt.autostart as autostart

    registry = FileRegistry(state_path)
    autostart._registry = lambda: registry
    autostart._available = lambda: True
    return registry
