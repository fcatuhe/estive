/**
 * Embedded Python filtered Secret Service (org.freedesktop.secrets) D-Bus proxy.
 *
 * Runs on the host attached to:
 *  - UPSTREAM_DBUS_ADDRESS: the host user's real session bus (gnome-keyring / KWallet)
 *  - PROXY_DBUS_ADDRESS:    a private per-rule dbus-daemon socket mounted inside bwrap
 *  - SECRET_ALLOWLIST_JSON: JSON array of attribute matchers, e.g.
 *                           [{"service": "gemini", "username": "antigravity"}]
 *
 * Only items whose attributes match at least one allowlist entry are visible or
 * readable/updatable through the private bus. Every other secret in the host
 * keyring (Bitwarden, GitHub CLI, Chrome/Brave Safe Storage, etc.) is invisible
 * and denied even if a sandboxed caller guesses an object path.
 */
export const SECRET_PROXY_PY = String.raw`
import json
import os
import signal
import sys

import dbus
import dbus.bus
import dbus.mainloop.glib
import dbus.service
from gi.repository import GLib

SERVICE_NAME = "org.freedesktop.secrets"
SERVICE_PATH = "/org/freedesktop/secrets"
COLLECTION_PATH = "/org/freedesktop/secrets/collection/default"
ALIAS_DEFAULT_PATH = "/org/freedesktop/secrets/aliases/default"
ITEMS_PREFIX = "/org/freedesktop/secrets/collection/default/i"
SESSIONS_PREFIX = "/org/freedesktop/secrets/session"

IFACE_SERVICE = "org.freedesktop.Secret.Service"
IFACE_COLLECTION = "org.freedesktop.Secret.Collection"
IFACE_ITEM = "org.freedesktop.Secret.Item"
IFACE_SESSION = "org.freedesktop.Secret.Session"
IFACE_PROPS = "org.freedesktop.DBus.Properties"

ERR_ACCESS_DENIED = "org.freedesktop.DBus.Error.AccessDenied"
ERR_NO_SUCH_OBJECT = "org.freedesktop.Secret.Error.NoSuchObject"


def _to_str_dict(raw):
    return {str(k): str(v) for k, v in dict(raw).items()}


ALLOWED_WRITE_EXTRA_ATTR_KEYS = {"xdg:schema"}


def matches_allowlist(attrs, allowlist):
    str_attrs = _to_str_dict(attrs)
    for rule in allowlist:
        if not rule:
            continue
        if all(str_attrs.get(k) == v for k, v in rule.items()):
            return True
    return False


def matches_allowlist_strict(attrs, allowlist):
    """For write operations (CreateItem / Set Attributes), reject extra keys outside the matched rule."""
    str_attrs = _to_str_dict(attrs)
    for rule in allowlist:
        if not rule:
            continue
        if all(str_attrs.get(k) == v for k, v in rule.items()):
            allowed_keys = set(rule.keys()) | ALLOWED_WRITE_EXTRA_ATTR_KEYS
            if set(str_attrs.keys()).issubset(allowed_keys):
                return True
    return False


class ProxyState:
    def __init__(self, upstream_bus, allowlist):
        self.upstream = upstream_bus
        self.allowlist = allowlist
        self.upstream_service_obj = upstream_bus.get_object(SERVICE_NAME, SERVICE_PATH)
        self.upstream_service = dbus.Interface(self.upstream_service_obj, IFACE_SERVICE)

        self._next_item_id = 1
        self._real_to_proxy_item = {}
        self._proxy_to_real_item = {}

        self._next_session_id = 1
        self._max_sessions = 128
        self._proxy_to_real_session = {}
        self._real_to_proxy_session = {}

    def default_collection_real_path(self):
        path = str(self.upstream_service.ReadAlias("default"))
        if not path or path == "/":
            raise dbus.DBusException("Host default keyring collection is unavailable", name=ERR_NO_SUCH_OBJECT)
        return path

    def get_real_item_attrs(self, real_path):
        obj = self.upstream.get_object(SERVICE_NAME, real_path)
        props = dbus.Interface(obj, IFACE_PROPS)
        return _to_str_dict(props.Get(IFACE_ITEM, "Attributes"))

    def is_real_item_allowed(self, real_path):
        try:
            attrs = self.get_real_item_attrs(real_path)
            return matches_allowlist(attrs, self.allowlist)
        except Exception:
            return False

    def map_allowed_real_item(self, real_path):
        real_str = str(real_path)
        if not self.is_real_item_allowed(real_str):
            return None
        existing = self._real_to_proxy_item.get(real_str)
        if existing:
            return dbus.ObjectPath(existing)
        proxy_path = f"{ITEMS_PREFIX}/{self._next_item_id}"
        self._next_item_id += 1
        self._real_to_proxy_item[real_str] = proxy_path
        self._proxy_to_real_item[proxy_path] = real_str
        return dbus.ObjectPath(proxy_path)

    def resolve_proxy_item(self, proxy_path):
        real_str = self._proxy_to_real_item.get(str(proxy_path))
        if not real_str or not self.is_real_item_allowed(real_str):
            raise dbus.DBusException("Item not found or denied by sandbox allowlist", name=ERR_NO_SUCH_OBJECT)
        return real_str

    def register_session(self, real_session_path):
        real_str = str(real_session_path)
        proxy_path = f"{SESSIONS_PREFIX}/s{self._next_session_id}"
        self._next_session_id += 1
        self._proxy_to_real_session[proxy_path] = real_str
        self._real_to_proxy_session[real_str] = proxy_path
        while len(self._proxy_to_real_session) > self._max_sessions:
            oldest_proxy = next(iter(self._proxy_to_real_session))
            self.close_session(oldest_proxy)
        return dbus.ObjectPath(proxy_path)

    def resolve_session(self, proxy_session_path):
        real_str = self._proxy_to_real_session.get(str(proxy_session_path))
        if not real_str:
            raise dbus.DBusException("Invalid secret session", name=ERR_NO_SUCH_OBJECT)
        return dbus.ObjectPath(real_str)

    def close_session(self, proxy_session_path):
        proxy_str = str(proxy_session_path)
        real_str = self._proxy_to_real_session.pop(proxy_str, None)
        if not real_str:
            return
        self._real_to_proxy_session.pop(real_str, None)
        try:
            obj = self.upstream.get_object(SERVICE_NAME, real_str)
            dbus.Interface(obj, IFACE_SESSION).Close()
        except Exception:
            pass

    def rewrite_secret_to_proxy(self, secret_tuple, fallback_proxy_session):
        real_sess, params, value, content_type = secret_tuple
        proxy_sess = self._real_to_proxy_session.get(str(real_sess), str(fallback_proxy_session))
        return (
            dbus.ObjectPath(proxy_sess),
            dbus.Array([dbus.Byte(b) for b in params], signature="y"),
            dbus.Array([dbus.Byte(b) for b in value], signature="y"),
            dbus.String(content_type),
        )

    def rewrite_secret_to_real(self, secret_tuple):
        proxy_sess, params, value, content_type = secret_tuple
        real_sess = self.resolve_session(proxy_sess)
        return (
            real_sess,
            dbus.Array([dbus.Byte(b) for b in params], signature="y"),
            dbus.Array([dbus.Byte(b) for b in value], signature="y"),
            dbus.String(content_type),
        )

    def allowed_items_in_default_collection(self):
        real_col = self.default_collection_real_path()
        col_obj = self.upstream.get_object(SERVICE_NAME, real_col)
        col_props = dbus.Interface(col_obj, IFACE_PROPS)
        raw_items = col_props.Get(IFACE_COLLECTION, "Items")
        allowed = []
        for item_path in raw_items:
            mapped = self.map_allowed_real_item(item_path)
            if mapped is not None:
                allowed.append(mapped)
        return dbus.Array(allowed, signature="o")


class FilteredService(dbus.service.Object):
    def __init__(self, proxy_bus, state):
        super().__init__(proxy_bus, SERVICE_PATH)
        self.state = state

    @dbus.service.method(IFACE_SERVICE, in_signature="sv", out_signature="vo")
    def OpenSession(self, algorithm, input_val):
        output, real_session = self.state.upstream_service.OpenSession(algorithm, input_val)
        proxy_session = self.state.register_session(real_session)
        return output, proxy_session

    @dbus.service.method(IFACE_SERVICE, in_signature="a{sv}s", out_signature="oo")
    def CreateCollection(self, properties, alias):
        raise dbus.DBusException("CreateCollection is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_SERVICE, in_signature="a{ss}", out_signature="aoao")
    def SearchItems(self, attributes):
        unlocked, locked = self.state.upstream_service.SearchItems(attributes)
        out_unlocked = []
        for path in unlocked:
            mapped = self.state.map_allowed_real_item(path)
            if mapped is not None:
                out_unlocked.append(mapped)
        out_locked = []
        for path in locked:
            mapped = self.state.map_allowed_real_item(path)
            if mapped is not None:
                out_locked.append(mapped)
        return dbus.Array(out_unlocked, signature="o"), dbus.Array(out_locked, signature="o")

    @dbus.service.method(IFACE_SERVICE, in_signature="ao", out_signature="aoo")
    def Unlock(self, objects):
        unlocked_proxy = []
        real_objects = []
        reverse_map = {}
        for obj_path in objects:
            s = str(obj_path)
            if s in (COLLECTION_PATH, ALIAS_DEFAULT_PATH):
                real_col = self.state.default_collection_real_path()
                col_obj = self.state.upstream.get_object(SERVICE_NAME, real_col)
                locked = bool(dbus.Interface(col_obj, IFACE_PROPS).Get(IFACE_COLLECTION, "Locked"))
                if locked:
                    raise dbus.DBusException("Unlocking a locked host collection is denied in sandbox", name=ERR_ACCESS_DENIED)
                unlocked_proxy.append(dbus.ObjectPath(s))
                continue
            real_item = self.state.resolve_proxy_item(s)
            real_objects.append(dbus.ObjectPath(real_item))
            reverse_map[real_item] = s
        if real_objects:
            unlocked_real, _prompt = self.state.upstream_service.Unlock(dbus.Array(real_objects, signature="o"))
            for p in unlocked_real:
                mapped = reverse_map.get(str(p))
                if mapped:
                    unlocked_proxy.append(dbus.ObjectPath(mapped))
        return dbus.Array(unlocked_proxy, signature="o"), dbus.ObjectPath("/")

    @dbus.service.method(IFACE_SERVICE, in_signature="ao", out_signature="aoo")
    def Lock(self, objects):
        raise dbus.DBusException("Lock is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_SERVICE, in_signature="", out_signature="")
    def LockService(self):
        raise dbus.DBusException("LockService is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_SERVICE, in_signature="o", out_signature="o")
    def ChangeLock(self, collection):
        raise dbus.DBusException("ChangeLock is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_SERVICE, in_signature="aoo", out_signature="a{o(oayays)}")
    def GetSecrets(self, items, session):
        real_session = self.state.resolve_session(session)
        real_to_proxy = {}
        real_items = []
        for proxy_item in items:
            real_path = self.state.resolve_proxy_item(proxy_item)
            real_items.append(dbus.ObjectPath(real_path))
            real_to_proxy[real_path] = str(proxy_item)
        if not real_items:
            return dbus.Dictionary({}, signature="o(oayays)")
        raw_secrets = self.state.upstream_service.GetSecrets(dbus.Array(real_items, signature="o"), real_session)
        result = {}
        for real_path, secret_tuple in raw_secrets.items():
            proxy_path = real_to_proxy.get(str(real_path))
            if proxy_path:
                result[dbus.ObjectPath(proxy_path)] = self.state.rewrite_secret_to_proxy(secret_tuple, session)
        return dbus.Dictionary(result, signature="o(oayays)")

    @dbus.service.method(IFACE_SERVICE, in_signature="s", out_signature="o")
    def ReadAlias(self, name):
        if str(name) == "default":
            return dbus.ObjectPath(COLLECTION_PATH)
        return dbus.ObjectPath("/")

    @dbus.service.method(IFACE_SERVICE, in_signature="so", out_signature="")
    def SetAlias(self, name, collection):
        raise dbus.DBusException("SetAlias is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface_name, property_name):
        if str(interface_name) == IFACE_SERVICE and str(property_name) == "Collections":
            return dbus.Array([dbus.ObjectPath(COLLECTION_PATH)], signature="o")
        raise dbus.DBusException(f"Unknown property {interface_name}.{property_name}")

    @dbus.service.method(IFACE_PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface_name):
        if str(interface_name) == IFACE_SERVICE:
            return dbus.Dictionary(
                {"Collections": dbus.Array([dbus.ObjectPath(COLLECTION_PATH)], signature="o")},
                signature="sv",
            )
        return dbus.Dictionary({}, signature="sv")

    @dbus.service.method(IFACE_PROPS, in_signature="ssv", out_signature="")
    def Set(self, interface_name, property_name, value):
        raise dbus.DBusException("Properties are read-only on sandbox service", name=ERR_ACCESS_DENIED)


class FilteredCollection(dbus.service.Object):
    def __init__(self, proxy_bus, state, object_path):
        super().__init__(proxy_bus, object_path)
        self.state = state

    def _real_collection(self):
        real_path = self.state.default_collection_real_path()
        obj = self.state.upstream.get_object(SERVICE_NAME, real_path)
        return obj, dbus.Interface(obj, IFACE_COLLECTION), dbus.Interface(obj, IFACE_PROPS)

    @dbus.service.method(IFACE_COLLECTION, in_signature="", out_signature="o")
    def Delete(self):
        raise dbus.DBusException("Collection.Delete is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_COLLECTION, in_signature="a{ss}", out_signature="ao")
    def SearchItems(self, attributes):
        _obj, iface, _props = self._real_collection()
        real_items = iface.SearchItems(attributes)
        out = []
        for path in real_items:
            mapped = self.state.map_allowed_real_item(path)
            if mapped is not None:
                out.append(mapped)
        return dbus.Array(out, signature="o")

    @dbus.service.method(IFACE_COLLECTION, in_signature="a{sv}(oayays)b", out_signature="oo")
    def CreateItem(self, properties, secret, replace):
        attrs = properties.get("org.freedesktop.Secret.Item.Attributes")
        if attrs is None or not matches_allowlist_strict(attrs, self.state.allowlist):
            raise dbus.DBusException(
                "CreateItem denied: attributes do not strictly match sandbox secretServiceAllowlist",
                name=ERR_ACCESS_DENIED,
            )
        real_secret = self.state.rewrite_secret_to_real(secret)
        _obj, iface, _props = self._real_collection()
        real_item, _prompt = iface.CreateItem(properties, real_secret, bool(replace))
        mapped = self.state.map_allowed_real_item(real_item)
        if mapped is None:
            raise dbus.DBusException("Created item failed allowlist verification", name=ERR_ACCESS_DENIED)
        return mapped, dbus.ObjectPath("/")

    @dbus.service.method(IFACE_PROPS, in_signature="ss", out_signature="v")
    def Get(self, interface_name, property_name):
        if str(interface_name) != IFACE_COLLECTION:
            raise dbus.DBusException(f"Unknown property {interface_name}.{property_name}")
        key = str(property_name)
        if key == "Label":
            return dbus.String("Sandbox Filtered Keyring")
        if key == "Items":
            return self.state.allowed_items_in_default_collection()
        if key == "Locked":
            _obj, _iface, props = self._real_collection()
            return dbus.Boolean(props.Get(IFACE_COLLECTION, "Locked"))
        if key in ("Created", "Modified"):
            _obj, _iface, props = self._real_collection()
            return dbus.UInt64(props.Get(IFACE_COLLECTION, key))
        raise dbus.DBusException(f"Unknown property {interface_name}.{key}")

    @dbus.service.method(IFACE_PROPS, in_signature="s", out_signature="a{sv}")
    def GetAll(self, interface_name):
        if str(interface_name) != IFACE_COLLECTION:
            return dbus.Dictionary({}, signature="sv")
        _obj, _iface, props = self._real_collection()
        return dbus.Dictionary(
            {
                "Items": self.state.allowed_items_in_default_collection(),
                "Label": dbus.String("Sandbox Filtered Keyring"),
                "Locked": dbus.Boolean(props.Get(IFACE_COLLECTION, "Locked")),
                "Created": dbus.UInt64(props.Get(IFACE_COLLECTION, "Created")),
                "Modified": dbus.UInt64(props.Get(IFACE_COLLECTION, "Modified")),
            },
            signature="sv",
        )

    @dbus.service.method(IFACE_PROPS, in_signature="ssv", out_signature="")
    def Set(self, interface_name, property_name, value):
        raise dbus.DBusException("Collection properties are read-only in sandbox", name=ERR_ACCESS_DENIED)


class FilteredItems(dbus.service.FallbackObject):
    def __init__(self, proxy_bus, state):
        super().__init__(proxy_bus, ITEMS_PREFIX)
        self.state = state

    def _real_item(self, object_path):
        real_path = self.state.resolve_proxy_item(object_path)
        obj = self.state.upstream.get_object(SERVICE_NAME, real_path)
        return obj, dbus.Interface(obj, IFACE_ITEM), dbus.Interface(obj, IFACE_PROPS)

    @dbus.service.method(IFACE_ITEM, in_signature="", out_signature="o", path_keyword="object_path")
    def Delete(self, object_path=None):
        raise dbus.DBusException("Item.Delete is denied in sandbox", name=ERR_ACCESS_DENIED)

    @dbus.service.method(IFACE_ITEM, in_signature="o", out_signature="(oayays)", path_keyword="object_path")
    def GetSecret(self, session, object_path=None):
        real_session = self.state.resolve_session(session)
        _obj, iface, _props = self._real_item(object_path)
        secret_tuple = iface.GetSecret(real_session)
        return self.state.rewrite_secret_to_proxy(secret_tuple, session)

    @dbus.service.method(IFACE_ITEM, in_signature="(oayays)", out_signature="", path_keyword="object_path")
    def SetSecret(self, secret, object_path=None):
        real_secret = self.state.rewrite_secret_to_real(secret)
        _obj, iface, _props = self._real_item(object_path)
        iface.SetSecret(real_secret)

    @dbus.service.method(IFACE_PROPS, in_signature="ss", out_signature="v", path_keyword="object_path")
    def Get(self, interface_name, property_name, object_path=None):
        if str(interface_name) != IFACE_ITEM:
            raise dbus.DBusException(f"Unknown property {interface_name}.{property_name}")
        key = str(property_name)
        _obj, _iface, props = self._real_item(object_path)
        if key == "Locked":
            return dbus.Boolean(props.Get(IFACE_ITEM, "Locked"))
        if key == "Attributes":
            return dbus.Dictionary(_to_str_dict(props.Get(IFACE_ITEM, "Attributes")), signature="ss")
        if key in ("Label", "Type"):
            return dbus.String(props.Get(IFACE_ITEM, key))
        if key in ("Created", "Modified"):
            return dbus.UInt64(props.Get(IFACE_ITEM, key))
        raise dbus.DBusException(f"Unknown property {interface_name}.{key}")

    @dbus.service.method(IFACE_PROPS, in_signature="s", out_signature="a{sv}", path_keyword="object_path")
    def GetAll(self, interface_name, object_path=None):
        if str(interface_name) != IFACE_ITEM:
            return dbus.Dictionary({}, signature="sv")
        _obj, _iface, props = self._real_item(object_path)
        attrs = _to_str_dict(props.Get(IFACE_ITEM, "Attributes"))
        return dbus.Dictionary(
            {
                "Locked": dbus.Boolean(props.Get(IFACE_ITEM, "Locked")),
                "Attributes": dbus.Dictionary(attrs, signature="ss"),
                "Label": dbus.String(props.Get(IFACE_ITEM, "Label")),
                "Type": dbus.String(props.Get(IFACE_ITEM, "Type")),
                "Created": dbus.UInt64(props.Get(IFACE_ITEM, "Created")),
                "Modified": dbus.UInt64(props.Get(IFACE_ITEM, "Modified")),
            },
            signature="sv",
        )

    @dbus.service.method(IFACE_PROPS, in_signature="ssv", out_signature="", path_keyword="object_path")
    def Set(self, interface_name, property_name, value, object_path=None):
        if str(interface_name) != IFACE_ITEM:
            raise dbus.DBusException("Unsupported interface", name=ERR_ACCESS_DENIED)
        key = str(property_name)
        _obj, _iface, props = self._real_item(object_path)
        if key == "Attributes":
            if not matches_allowlist_strict(value, self.state.allowlist):
                raise dbus.DBusException("Cannot modify attributes outside strict allowlist", name=ERR_ACCESS_DENIED)
            props.Set(IFACE_ITEM, key, dbus.Dictionary(_to_str_dict(value), signature="ss"))
            return
        if key == "Label":
            props.Set(IFACE_ITEM, key, dbus.String(value))
            return
        raise dbus.DBusException(f"Property {key} is read-only in sandbox", name=ERR_ACCESS_DENIED)


class FilteredSessions(dbus.service.FallbackObject):
    def __init__(self, proxy_bus, state):
        super().__init__(proxy_bus, SESSIONS_PREFIX)
        self.state = state

    @dbus.service.method(IFACE_SESSION, in_signature="", out_signature="", path_keyword="object_path")
    def Close(self, object_path=None):
        self.state.close_session(object_path)


def main():
    upstream_addr = os.environ.get("UPSTREAM_DBUS_ADDRESS") or ""
    if not upstream_addr:
        xdg = os.environ.get("XDG_RUNTIME_DIR", "")
        if xdg and os.path.exists(os.path.join(xdg, "bus")):
            upstream_addr = f"unix:path={os.path.join(xdg, 'bus')}"
    proxy_addr = os.environ.get("PROXY_DBUS_ADDRESS", "")
    allowlist_raw = os.environ.get("SECRET_ALLOWLIST_JSON", "[]")
    allowlist = json.loads(allowlist_raw)

    if not upstream_addr:
        sys.stderr.write("secret-proxy: UPSTREAM_DBUS_ADDRESS is not set\n")
        sys.exit(2)
    if not proxy_addr:
        sys.stderr.write("secret-proxy: PROXY_DBUS_ADDRESS is not set\n")
        sys.exit(2)

    dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
    upstream_bus = dbus.bus.BusConnection(upstream_addr)
    proxy_bus = dbus.bus.BusConnection(proxy_addr)

    _bus_name = dbus.service.BusName(SERVICE_NAME, bus=proxy_bus, do_not_queue=True)
    state = ProxyState(upstream_bus, allowlist)
    _service = FilteredService(proxy_bus, state)
    _collection = FilteredCollection(proxy_bus, state, COLLECTION_PATH)
    _alias = FilteredCollection(proxy_bus, state, ALIAS_DEFAULT_PATH)
    _items = FilteredItems(proxy_bus, state)
    _sessions = FilteredSessions(proxy_bus, state)

    loop = GLib.MainLoop()

    def _handle_sig(_signum, _frame):
        loop.quit()

    signal.signal(signal.SIGTERM, _handle_sig)
    signal.signal(signal.SIGINT, _handle_sig)

    sys.stdout.write("READY\n")
    sys.stdout.flush()
    loop.run()


if __name__ == "__main__":
    main()
`;
