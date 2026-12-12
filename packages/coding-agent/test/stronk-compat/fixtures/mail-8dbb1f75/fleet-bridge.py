"""Which fleet an omp session is in, decided by the pinned messdeck package itself and never by a copy in the add-on.

Run as: /usr/bin/python3 -I -S -B fleet-bridge.py PROGRAM   (the request is one JSON object on standard input)
PROGRAM is the messdeck command the add-on runs. The package is the messdeck folder of the pin that command leads to.

Request:  {"home": "/abs/home", "session": "<HERDR_SESSION or null>", "pairs": [[root or null, state or null], ...]}
Answer:   one JSON line and exit 0, either {"fleet": null} (Ives's fleet: the add-on changes nothing) or
          {"fleet": {"root", "state", "session", "registry", "configRoot"}} for a fleet of the pinned fleet table. configRoot
          is null when the fleet's Messdeck instance cannot be decided; the add-on then takes the fleet as unusable.
Anything unusable (a half pair, a relative path, a pair that names another fleet than the session does, a table or
package that cannot be read) exits 2 with no answer, and the add-on then binds nothing.

Trust boundary. Before any pin code is imported or run, the bridge makes the check the launcher (bin/messdeck) makes:
the pin's forwarder/pincheck.py must have the hash written below, and its verify() must admit the whole pin. That also
sets the source-only bytecode redirect, so a stale or planted .pyc is never used. A pin that is not admitted exits 126
with the launcher's own refusal line and nothing of the pin has run. The bridge imports only standard library modules
before that, and runs without site packages and without user site (-I -S).

The own session name, the fleet rows, the pair decision, the fleet's folders and its Messdeck instance all come from
messdeck/fleettable.py, commander.py, fleetdefs.py and paths.py. The instance table is read only for a fleet of the
table, so a session that is in no row never depends on it.
"""
import hashlib
import json
import os
import pathlib
import shutil
import sys

# The same hash as LOADER_SHA256 in bin/messdeck. It is written here and never read from the pin being checked, so a
# changed pin cannot vouch for itself. A test keeps the two equal.
LOADER_SHA256 = "45e87ab7ba364d8f24114b7090367fb28ca192d882a175c8c36cd7f6a08ea484"
REFUSED_LINE = "Messdeck refused: pin files changed"
REFUSED_EXIT = 126


def refuse():
    sys.exit(2)


def pin_of(program):
    found = program if "/" in program else shutil.which(program)
    if not found:
        refuse()
    return os.path.dirname(os.path.dirname(os.path.realpath(found)))


def admit(root):
    """The launcher's own check (bin/messdeck), made before anything of the pin is imported."""
    loader_path = pathlib.Path(root) / "forwarder/pincheck.py"
    try:
        loader = loader_path.read_bytes()
        if hashlib.sha256(loader).hexdigest() != LOADER_SHA256:
            raise ValueError("pin")
        checked = {}
        exec(compile(loader, str(loader_path), "exec"), checked)
        checked["verify"](pathlib.Path(root))
    except Exception:
        print(REFUSED_LINE, file=sys.stderr)
        sys.exit(REFUSED_EXIT)


def main():
    pin = pin_of(sys.argv[1])
    admit(pin)
    sys.path.insert(0, pin)
    from messdeck import commander, fleetdefs, fleettable, paths
    from messdeck.constants import IVES

    request = json.load(sys.stdin)
    home, session, pairs = request["home"], request["session"], request["pairs"]
    os.environ["HOME"] = home

    name, row = None, None
    if session and session != fleettable.IVES_SESSION:
        table = fleettable.load_table()
        name, row = next(((key, value) for key, value in table.items() if value["session"] == session), (None, None))
    chief = row["commander"] if row else IVES

    for root, state in pairs:
        if root is None and state is None:
            continue
        if root is None or state is None or not os.path.isabs(root) or not os.path.isabs(state):
            refuse()
        env = {"HOME": home, "MESSDECK_ROOT": root, "MESSDECK_FLEET_STATE": state}
        if commander.commander(fleetdefs.Settings.from_env(env)) != chief:
            refuse()

    if row is None:
        print(json.dumps({"fleet": None}))
        return
    chosen = fleettable.pinned(name, home)
    env = {"HOME": home, "MESSDECK_ROOT": str(chosen.root), "MESSDECK_FLEET_STATE": str(chosen.state)}
    registry = str(fleetdefs.Settings.from_env(env).state / "registry.json")
    try:
        config_root = str(paths.Paths.from_env({}).for_instance(commander.fleet_instance(env)).config_root)
    except Exception:
        config_root = None
    print(json.dumps({"fleet": {"root": str(chosen.root), "state": str(chosen.state), "session": chosen.session,
                                "registry": registry, "configRoot": config_root}}))


try:
    main()
except SystemExit:
    raise
except Exception:
    sys.exit(2)
