def _v3(x, d=(0.0, 0.0, 0.0)):
    if not x:
        return Vector(float(d[0]), float(d[1]), float(d[2]))
    return Vector(float(x[0]), float(x[1]), float(x[2]))

def _dir(x, d=(0.0, 0.0, 1.0)):
    # "X"/"Y"/"Z" are accepted everywhere a direction is expected, not just
    # [x,y,z]: writing axis:'Y' is what a human means when revolving a sketch.
    if isinstance(x, str) and x.strip().upper() in ("X", "Y", "Z"):
        x = {"X": (1.0, 0.0, 0.0), "Y": (0.0, 1.0, 0.0), "Z": (0.0, 0.0, 1.0)}[x.strip().upper()]
    v = _v3(x, d)
    return v if v.Length > 1e-9 else _v3(d, (0.0, 0.0, 1.0))

def _anchor(_spec, _cur):
    # A feature can hang off a face instead of absolute coordinates:
    #   "at": {"ref": {"axis":"Z","mode":"aligned","dir":"+","type":"plane"},
    #          "offset": [10, 0, 0]}
    # The point is the face's centre plus the offset in world axes, so changing
    # the thickness upstream moves the hole with the face instead of leaving it
    # floating at the old Z.
    if not isinstance(_spec, dict) or "ref" not in _spec:
        return None
    if _cur is None:
        raise RuntimeError("at.ref 需要前面至少有一个已建好的实体")
    _hits = _sel(_cur, "face", _spec.get("ref") or {})
    if not _hits:
        raise RuntimeError("at.ref 没有选中任何面：%s" % json.dumps(_spec.get("ref"), ensure_ascii=False))
    _off = _spec.get("offset")
    return _center_of(_hits[0]) + (_v3(_off) if _off else Vector(0.0, 0.0, 0.0))


_SK_CONSTRAINT = {
    "coincident": ("Coincident", "ab2"), "concentric": ("Coincident", "circles"),
    "horizontal": ("Horizontal", "one"), "vertical": ("Vertical", "one"),
    "parallel": ("Parallel", "pair"), "perpendicular": ("Perpendicular", "pair"),
    "tangent": ("Tangent", "pair"), "distance_x": ("DistanceX", "size"),
    "distance_y": ("DistanceY", "size"), "radius": ("Radius", "size_one"),
    "angle": ("Angle", "size_pair"), "distance": ("Distance", "ab2v"),
    "equal": ("Equal", "pair"), "symmetric": ("Symmetric", "sym3"),
}

def _sketch(name):
    import Sketcher
    spec = _SKETCHES.get(name)
    if not spec:
        raise RuntimeError("no such sketch: %s" % name)
    doc = FreeCAD.newDocument("sk_" + name)
    sk = doc.addObject("Sketcher::SketchObject", "K")
    ids = []
    for g in spec.get("geometry") or []:
        t = g.get("type")
        if t == "line":
            sk.addGeometry(Part.LineSegment(_v3(g["p1"]), _v3(g["p2"])), False)
        elif t == "circle":
            sk.addGeometry(Part.Circle(_v3(g["c"]), Vector(0, 0, 1), float(g["r"])), False)
        else:
            raise RuntimeError("sketch %s: unknown geometry %s" % (name, t))
        ids.append(g.get("id"))
    ix = dict((gid, i) for i, gid in enumerate(ids))
    def gi(ref):
        if ref not in ix:
            raise RuntimeError("sketch %s: constraint refers to missing geometry %s" % (name, ref))
        return ix[ref]
    dims = []
    for c in spec.get("constraints") or []:
        t = c.get("type")
        row = _SK_CONSTRAINT.get(t)
        if not row:
            raise RuntimeError("sketch %s: unknown constraint %s" % (name, t))
        fc, form = row
        v = c.get("value")
        if form == "one":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"])))
        elif form == "ab2":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), int(c.get("pa", 1)), gi(c["b"]), int(c.get("pb", 1))))
        elif form == "circles":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), 3, gi(c["b"]), 3))
        elif form == "pair":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), gi(c["b"])))
        elif form == "size":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), int(c.get("pa", 2)), float(v)))
            dims.append((c, fc, (gi(c["a"]), int(c.get("pa", 2))), None, float(v)))
        elif form == "size_one":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), float(v)))
            dims.append((c, fc, (gi(c["a"]), None), None, float(v)))
        elif form == "ab2v":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), int(c.get("pa", 1)), gi(c["b"]), int(c.get("pb", 2)), float(v)))
            dims.append((c, fc, (gi(c["a"]), int(c.get("pa", 1))), (gi(c["b"]), int(c.get("pb", 2))), float(v)))
        elif form == "sym3":
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), int(c.get("pa", 1)), gi(c["b"]), int(c.get("pb", 1)), gi(c.get("c")), int(c.get("pc", 1))))
        else:
            # Angle is documented in degrees because that is what a human types;
            # the solver wants radians.
            _sent = math.radians(float(v)) if fc == "Angle" else float(v)
            sk.addConstraint(Sketcher.Constraint(fc, gi(c["a"]), gi(c["b"]), _sent))
            dims.append((c, fc, (gi(c["a"]), None), (gi(c["b"]), None), float(v)))
    rc = sk.solve()
    if rc < 0:
        raise RuntimeError("sketch %s: solver failed (rc=%s), constraints conflict" % (name, rc))
    doc.recompute()
    for c, fc, ref1, ref2, want in dims:
        def _pt(ref):
            seg = sk.Geometry[ref[0]]
            return seg.StartPoint if ref[1] == 1 else seg.EndPoint
        if fc == "Radius":
            got = sk.Geometry[ref1[0]].Radius
        elif fc == "Distance":
            got = (_pt(ref2) - _pt(ref1)).Length
        elif fc in ("DistanceX", "DistanceY"):
            p = _pt(ref1)
            got = p.x if fc == "DistanceX" else p.y
        elif fc == "Equal":
            got = 1.0 if abs(sk.Geometry[ref1[0]].length() - sk.Geometry[ref2[0]].length()) <= 1e-6 else 0.0
            want = 1.0
        elif fc == "Angle":
            _a = sk.Geometry[ref1[0]]
            _b = sk.Geometry[ref2[0]]
            _va = _a.EndPoint - _a.StartPoint
            _vb = _b.EndPoint - _b.StartPoint
            _cos = max(-1.0, min(1.0, _va.dot(_vb) / (_va.Length * _vb.Length)))
            got = math.degrees(math.acos(_cos))
        else:
            continue
        if abs(got - want) > 1e-6:
            raise RuntimeError("sketch %s: constraint %s not satisfied: want %s got %.4f" % (name, c.get("id"), want, got))
    wires = sk.Shape.Wires
    if not wires:
        raise RuntimeError("sketch %s: not a closed contour (%d curves)" % (name, len(ids)))
    return wires[0]

def _prim(op, _cur=None):
    k = op.get("kind")
    _at_spec = op.get("at")
    _anchored = _anchor(_at_spec, _cur) if isinstance(_at_spec, dict) else None
    at = _anchored if _anchored is not None else _v3(_at_spec)
    if k == "box":
        s = op.get("size") or [10, 10, 10]
        return Part.makeBox(float(s[0]), float(s[1]), float(s[2]), at)
    if k == "cylinder":
        return Part.makeCylinder(float(op["r"]), float(op["h"]), at, _dir(op.get("axis")))
    if k == "sphere":
        return Part.makeSphere(float(op["r"]), at)
    if k == "cone":
        return Part.makeCone(float(op["r1"]), float(op["r2"]), float(op["h"]), at, _dir(op.get("axis")))
    if k == "torus":
        return Part.makeTorus(float(op["r1"]), float(op["r2"]), at, _dir(op.get("axis")))
    if k == "extrude":
        if op.get("sketch"):
            wire = _sketch(str(op["sketch"]))
            vec = _dir(op.get("dir"), (0.0, 0.0, float(op.get("h") or 10.0)))
            draft = float(op.get("draft", 0.0) or 0.0)
            if abs(draft) < 1e-9:
                return Part.Face(wire).extrude(vec)
            # Draft: the section shrinks toward the far end, so the wall leans by
            # the requested angle instead of going straight up. Offsetting the
            # section in its own plane and lofting keeps the sides planar; a
            # plain extrude plus a taper would need a real BRepOffsetAPI call
            # that FreeCAD 0.20 does not expose to Python.
            if abs(draft) >= 89.0:
                raise RuntimeError("draft 需要 -89 到 89 度之间的角度")
            drop = abs(vec.Length) * math.tan(math.radians(abs(draft)))
            sign = -1.0 if draft > 0 else 1.0
            try:
                ring = wire.makeOffset2D(sign * drop, 0, False, False)
            except Exception:
                raise RuntimeError("draft 无法偏移这个截面：向内缩 %.3f mm 后没有面积了（减小角度或加大截面）" % drop)
            if ring.ShapeType != "Wire":
                raise RuntimeError("draft 无法偏移这个截面（可能是自交或太窄：需要向内缩 %.3f mm）" % drop)
            ring = ring.copy()
            ring.translate(vec)
            solid = Part.makeLoft([wire, ring], True)
            if abs(solid.Volume) < 1e-9:
                raise RuntimeError("draft 得到零体积：截面缩 %.3f mm 后已经没有面积了，减小角度" % drop)
            return solid
        base = float(op.get("base", 0.0))
        h = float(op.get("h", 0.0))
# Points may be 2D (z = base) or 3D; dir replaces the +Z extrusion,
        # which is what a chamfer prism or a slanted rib actually needs.
        pts = [tuple(p) for p in op["points"]]
        ps = [Vector(float(q[0]), float(q[1]), float(q[2]) if len(q) > 2 else base) for q in pts]
        vec = _v3(op.get("dir"), (0.0, 0.0, h)) if op.get("dir") else Vector(0.0, 0.0, h)
        if abs(vec.Length) < 1e-9:
            raise RuntimeError("extrude 需要 h 或 dir（当前的挤出向量长度为 0）")
        return Part.Face(Part.makePolygon(ps + [ps[0]])).extrude(vec)
    if k == "hole":
        # Standard hole: simple through/blind, counterbore, or countersink.
        # Returns the SOLID TO SUBTRACT, so callers write {kind:"cut", with:{kind:"hole",...}}.
        d = float(op.get("d", op.get("diameter", 0)) or 0)
        # r is the radius spelling every hint/example uses; accepting it here
        # means an honest r=3 hole cuts instead of silently subtracting a
        # zero-diameter cylinder (a plate came out with no holes, issue #39).
        if d <= 0 and float(op.get("r", 0) or 0) > 0:
            d = 2.0 * float(op.get("r"))
        if d <= 0:
            raise RuntimeError("hole 需要 d（直径）或 r（半径），> 0")
        dep = float(op.get("depth", 0) or 0)
        at = _v3(op.get("at"), (0.0, 0.0, 0.0))
        direc = _dir(op.get("dir"), (0.0, 0.0, -1.0))
        length = dep if dep > 0 else 200.0
        start = at - direc * 0.01
        body = Part.makeCylinder(d / 2.0, length + 0.02, start, direc)
        t = str(op.get("type", "simple")).lower()
        if t in ("counterbore", "cbore"):
            cbd = float(op.get("cb_d", op.get("cb_diameter", 0)) or 0)
            cbdep = float(op.get("cb_depth", 0) or 0)
            if cbd <= d or cbdep <= 0:
                raise RuntimeError("counterbore 需要 cb_d（> d）与 cb_depth（> 0）")
            body = body.fuse(Part.makeCylinder(cbd / 2.0, cbdep + 0.01, start, direc))
        elif t in ("countersink", "csink"):
            csd = float(op.get("cs_d", op.get("cs_diameter", 0)) or 0)
            ang = float(op.get("angle", 90.0))
            if csd <= d or not (10.0 <= ang <= 170.0):
                raise RuntimeError("countersink 需要 cs_d（> d）与 angle（10–170）")
            depth = (csd - d) / 2.0 / math.tan(math.radians(ang) / 2.0)
            body = body.fuse(Part.makeCone(d / 2.0, csd / 2.0, depth, start, direc))
        elif t != "simple":
            raise RuntimeError("hole 的 type 只能是 simple / counterbore / countersink：" + t)
        return body
    if k == "revolve":
        if op.get("sketch"):
            # Measured on 0.20.2: a face revolved about an axis that LIES IN its
            # plane gives a valid solid (ring: area x 2*pi*r_centroid); about an
            # axis PERPENDICULAR to its plane it gives a zero-thickness annulus
            # (Volume 0, isValid() still True). So the axis has to be explicit:
            # guessing it silently would produce 0 mm3 instead of an error.
            if op.get("axis") is None:
                raise RuntimeError("草图旋转要显式给 axis：草图平面内的轴（如 'Y' 或 [0,1,0]）会扫出实体；垂直于草图平面的轴（XY 草图的 Z）扫出的是零厚度圆环")
            face = Part.Face(_sketch(str(op["sketch"])))
            rev = face.revolve(_v3(op.get("origin")), _dir(op.get("axis"), (0.0, 0.0, 1.0)), float(op.get("angle", 360.0)))
            if abs(rev.Volume) < 1e-9:
                raise RuntimeError("草图旋转得到零体积：旋转轴垂直于草图平面（XY 草图 + Z 轴只会扫出零厚度圆环）。把 axis 换成草图平面内的轴，例如 axis:'Y'")
            return rev
        ps = [Vector(float(p[0]), 0.0, float(p[1])) for p in op["points"]]
        ang = float(op.get("angle", 360.0))
        return Part.Face(Part.makePolygon(ps + [ps[0]])).revolve(Vector(0.0, 0.0, 0.0), Vector(0.0, 0.0, 1.0), ang)
    if k == "loft":
        # Sections are sketches (or their wires) placed at different heights:
        # lofting two coplanar wires is degenerate on this kernel (Volume 0),
        # which is exactly what a mis-specified loft would look like.
        _sections = op.get("sections")
        if not isinstance(_sections, list) or len(_sections) < 2:
            raise RuntimeError("loft 需要至少两个 sections，例如 [{\"sketch\":\"S1\"},{\"sketch\":\"S2\",\"at\":[0,0,40]}]")
        _wires = []
        for _sec in _sections:
            _w = _sketch(str(_sec.get("sketch"))) if isinstance(_sec, dict) and _sec.get("sketch") else None
            if _w is None:
                raise RuntimeError("loft 的每个 section 都要有 sketch 名字")
            _at = _v3(_sec.get("at"), (0.0, 0.0, 0.0))
            if _at.Length > 1e-9:
                _w = _w.translated(_at)
            _wires.append(_w)
        _lofted = Part.makeLoft(_wires, True)
        if abs(_lofted.Volume) < 1e-9 and len(_wires) > 1:
            _z = [round(w.optimalBoundingBox().ZMin, 3) for w in _wires]
            raise RuntimeError("loft 得到零体积：所有截面在同一平面上（z=%s）。给 section 加 at:[0,0,z] 把它们分层" % str(_z))
        return _lofted
    if k == "sweep":
        _prof = _sketch(str(op["sketch"])) if op.get("sketch") else None
        if _prof is None:
            raise RuntimeError("sweep 需要 sketch（截面轮廓）")
        _pts = op.get("path")
        if not isinstance(_pts, list) or len(_pts) < 2:
            raise RuntimeError("sweep 需要 path：至少两个点 [[x,y,z], ...]")
        _path = Part.makePolygon([_v3(p) for p in _pts])
        _tr = int(op.get("transition", 2))
        _swept = Part.Wire(_path).makePipeShell([Part.Wire(_prof)], True, bool(op.get("frenet", False)), _tr)
        if abs(_swept.Volume) < 1e-9:
            raise RuntimeError("sweep 得到零体积：检查 path 是否退化（所有点共线）")
        return _swept
    raise RuntimeError("未知图元：" + str(k))

# ---- sub-shape selectors -------------------------------------------------
# Predicates over geometry, re-evaluated on every rebuild. No persistent ids:
# OCCT regenerates topology on each operation, so "the 7th face" is not a name.
# Failure is loud: an empty match raises with the spec and the item counts.
def _axis_of(_spec):
    _a = _spec.get("axis", "Z")
    if isinstance(_a, (list, tuple)):
        return Vector(float(_a[0]), float(_a[1]), float(_a[2]))
    _v = {"X": Vector(1.0, 0.0, 0.0), "Y": Vector(0.0, 1.0, 0.0), "Z": Vector(0.0, 0.0, 1.0)}.get(str(_a).upper())
    if _v is None:
        raise RuntimeError("选择器的 axis 只能是 X/Y/Z 或 [x,y,z]：%s" % str(_a))
    return _v


def _unit(_v):
    _n = (_v.x * _v.x + _v.y * _v.y + _v.z * _v.z) ** 0.5
    if _n < 1e-12:
        raise RuntimeError("选择器的方向长度为 0")
    return Vector(_v.x / _n, _v.y / _n, _v.z / _n)


def _dot(_a, _b):
    return float(_a.x * _b.x + _a.y * _b.y + _a.z * _b.z)


def _match_dir(_d, _ax, _mode, _sign):
    _u = _unit(_d)
    _a = _unit(_ax)
    _c = _dot(_u, _a)
    if _mode == "parallel":
        return abs(abs(_c) - 1.0) < 1e-3
    if _mode == "perpendicular":
        return abs(_c) < 1e-3
    return _c > 0.999 if _sign != "-" else _c < -0.999


def _core_of(s):
    # A shape read back from a BREP cache is a Compound, and Compound has no
    # CenterOfMass (only Solid does) — use the lone solid when there is one and
    # the bounding box otherwise. It only has to be a point *inside* the body.
    try:
        if len(s.Solids) == 1:
            return s.Solids[0].CenterOfMass
    except Exception:
        pass
    try:
        return s.optimalBoundingBox().Center
    except Exception:
        return Vector(0.0, 0.0, 0.0)

def _center_of(_it):
    _b = _it.optimalBoundingBox()
    return Vector((_b.XMin + _b.XMax) / 2.0, (_b.YMin + _b.YMax) / 2.0, (_b.ZMin + _b.ZMax) / 2.0)


def _sel(_shape, _kind, _spec):
    if not _spec:
        return []
    # A list of points is the shorthand for "these edges": each [x,y,z] picks
    # the edge passing nearest to it (issue #54.2). A plain string picks a
    # family — "vertical"/"z", "x", "y", "horizontal" or "all". Both avoid
    # making callers build a selector object just to round two corners.
    if _kind == "edge" and isinstance(_spec, (list, tuple)):
        _pts = list(_spec)
        if not _pts:
            return []
        _hits = []
        for _p in _pts:
            try:
                _pv = _v3(_p)
            except Exception:
                raise RuntimeError("edges 的点必须是 [x,y,z]：%s" % str(_p))
            _best, _bestd = None, None
            for _e in _shape.Edges:
                try:
                    _d = Part.Vertex(_pv).distToShape(_e)[0]
                except Exception:
                    continue
                if _bestd is None or _d < _bestd:
                    _best, _bestd = _e, _d
            if _best is None or _bestd is None or _bestd > 1.0:
                raise RuntimeError("edges 里这个点 %s 没找到边（最近 %s > 1.0）" % (str(_p), "%.2f" % _bestd if _bestd is not None else "无"))
            _hits.append(_best)
        return _hits
    if _kind == "edge" and isinstance(_spec, str):
        _w = _spec.strip().lower()
        if _w in ("all", "*"):
            return list(_shape.Edges)
        _dirs = {"vertical": (0.0, 0.0, 1.0), "z": (0.0, 0.0, 1.0),
                 "x": (1.0, 0.0, 0.0), "y": (0.0, 1.0, 0.0)}
        if _w not in _dirs and _w != "horizontal":
            raise RuntimeError("edges 规则只支持 vertical/z/x/y/horizontal/all：%s" % _spec)
        _out = []
        for _e in _shape.Edges:
            try:
                _u = _unit(_e.tangentAt(_e.FirstParameter))
            except Exception:
                continue
            if _w == "horizontal":
                if abs(_u.z) < 0.999:
                    _out.append(_e)
            elif abs(_dot(_u, Vector(*_dirs[_w]))) > 0.999:
                _out.append(_e)
        if not _out:
            raise RuntimeError("edges 规则 %s 没有选中任何边（当前形状有 %d 条边）" % (_spec, len(_shape.Edges)))
        return _out
    if not isinstance(_spec, dict):
        raise RuntimeError("选择器必须是对象、点数组或规则字符串：%s" % str(_spec))
    _ax = _axis_of(_spec)
    _mode = _spec.get("mode", "parallel")
    _sign = _spec.get("dir", "+")
    _tol = float(_spec.get("tol", 0.5))
    _want = _spec.get("type")
    _items = list(_shape.Edges) if _kind == "edge" else list(_shape.Faces)
    _word = "条边" if _kind == "edge" else "个面"
    _out = []
    for _it in _items:
        if _want:
            _cls = (_it.Curve.__class__.__name__ if _kind == "edge" else _it.Surface.__class__.__name__).lower()
            if str(_want).lower() not in _cls:
                continue
        if _kind == "edge":
            try:
                _d = _it.tangentAt(_it.FirstParameter)
            except Exception:
                _d = getattr(_it.Curve, "Direction", None)
                if _d is None:
                    continue
        else:
            try:
                _d = _it.normalAt(0.5, 0.5)
            except Exception:
                continue
        if not _match_dir(_d, _ax, _mode, _sign):
            continue
        if _spec.get("radius") is not None and _kind == "edge":
            _r = getattr(_it.Curve, "Radius", None)
            if _r is None or abs(float(_r) - float(_spec["radius"])) > _tol:
                continue
        _out.append(_it)
    if not _out:
        raise RuntimeError("选择器没有选中任何%s：%s（当前形状有 %d %s）" % (
            "边" if _kind == "edge" else "面", json.dumps(_spec, ensure_ascii=False), len(_items), _word))
    if _spec.get("near") is not None:
        _p = _v3(_spec["near"])
        _out.sort(key=lambda _it: (_center_of(_it) - _p).Length)
    elif _spec.get("pick") in ("max", "min"):
        _a = _unit(_ax)
        _rev = _spec["pick"] == "max"
        _out.sort(key=lambda _it: _dot(_center_of(_it), _a), reverse=_rev)
    if _spec.get("nth") is not None:
        _i = int(_spec["nth"])
        _out = _out[_i:_i + 1]
    elif _spec.get("pick") in ("max", "min", "near"):
        _out = _out[:1]
    if _spec.get("one") and len(_out) != 1:
        raise RuntimeError("选择器命中了 %d %s，但要求恰好 1 个：%s" % (
            len(_out), _word, json.dumps(_spec, ensure_ascii=False)))
    return _out


_shape = None
_errors = []
_executed = 0
_start = 0
# volume after each executed feature, keyed by id — the panel/caller reads a
# feature's contribution off this instead of toggling it and measuring (#54.3)
_vol_by_id = {}
# Incremental recompute: resume from the deepest cached prefix instead of
# replaying the whole chain. The cache is content-addressed by the op chain,
# so an entry is only used when every upstream feature is byte-identical.
if _RESUME and os.path.exists(_RESUME["brep"]):
    try:
        _cached = Part.Shape()
        _cached.read(_RESUME["brep"])
        if _cached.isValid() and not _cached.isNull():
            _shape = _cached
            _start = int(_RESUME["index"])
            _executed = _start
            # The panel reads each feature's own volume, so the resumed prefix
            # must report its volumes too: read them back from the cached breps
            # instead of showing null for every already-computed feature (#54.3).
            for _k0 in range(_start):
                try:
                    _s0 = Part.Shape()
                    _s0.read(os.path.join(_CACHE["dir"], "f_%s.brep" % _CACHE["hashes"][_k0]))
                    if not _s0.isNull():
                        _vol_by_id[_OPS[_k0].get("_id")] = round(float(_s0.Volume), 3)
                except Exception:
                    pass
    except Exception as _e:
        _shape = None
        _start = 0
for _idx, _op in enumerate(_OPS):
    if _idx < _start:
        continue
    _k = _op.get("kind")
    if _k == "__skip__":
        continue
    _snap = _shape
    try:
        if _k in ("box", "cylinder", "sphere", "cone", "torus", "extrude", "revolve", "loft", "sweep"):
            _s = _prim(_op, _shape)
            _shape = _s if _shape is None else _shape.fuse(_s)
        elif _k in ("fuse", "cut", "common"):
# A U-shaped wall is one feature, not two: with takes a list, and
            # the tools are combined in order against the running shape.
            _ws = _op["with"]
            if not isinstance(_ws, (list, tuple)):
                _ws = [_ws]
            for _w in _ws:
                # Nested tools inherit the step's identity so an error inside
                # {kind:"cut", with:{...}} still says which feature failed.
                if isinstance(_w, dict):
                    _w = dict(_w)
                    _w.setdefault("_id", _op.get("_id"))
                    _w.setdefault("_label", _op.get("_label"))
                _s = _prim(_w, _shape)
                _shape = _shape.fuse(_s) if _k == "fuse" else (_shape.cut(_s) if _k == "cut" else _shape.common(_s))
        elif _k == "fillet":
            _eds = _sel(_shape, "edge", _op.get("edges")) or list(_shape.Edges)
            _shape = _shape.makeFillet(float(_op["r"]), _eds)
        elif _k == "chamfer":
            _eds = _sel(_shape, "edge", _op.get("edges")) or list(_shape.Edges)
            _shape = _shape.makeChamfer(float(_op["d"]), _eds)
        elif _k == "shell":
            _t = float(_op["t"])
            _open = _op.get("open", "none")
            _open_faces = _sel(_shape, "face", _op.get("faces"))
            if _open_faces:
                # Hollow, then cut a prism outward from each chosen face. FreeCAD
                # 0.20's Part module has no makeThickSolid*; extruding the face
                # along its own normal is the portable equivalent and keeps the
                # opening exactly where the selector pointed.
                _hollow = _shape.makeOffsetShape(-_t, 1e-6)
                _shell = _shape.cut(_hollow)
                _far = (_shape.optimalBoundingBox().DiagonalLength or 100.0) * 2.0
                for _f in _open_faces:
                    _cls = _f.Surface.__class__.__name__
                    if _cls != "Plane":
                        raise RuntimeError("shell 的 faces 选择器目前只支持平面（收到 %s）" % _cls)
                    _nrm = _unit(_f.normalAt(0.5, 0.5))
                    # Outward = away from the solid's centre of mass. A face's
                    # stored orientation can point inward; cutting inward would
                    # remove nothing (the interior is already hollow), and
                    # cutting both ways would punch a hole clean through.
                    _away = _center_of(_f) - _core_of(_shape)
                    if _dot(_nrm, _away) < 0:
                        _nrm = Vector(0.0 - _nrm.x, 0.0 - _nrm.y, 0.0 - _nrm.z)
                    # Cut the wall itself: start a hair outside the plane and go
                    # inward by exactly the wall thickness. Extruding *outward*
                    # would graze the face and remove nothing.
                    _inn = Vector(0.0 - _nrm.x, 0.0 - _nrm.y, 0.0 - _nrm.z)
                    _pr = _f.translated(_nrm * 0.01).extrude(_inn * (_t + 0.02))
                    _shell = _shell.cut(_pr)
                _shape = _shell
                _executed = _idx + 1
                _vol_by_id[_op.get("_id")] = round(float(_shape.Volume), 3)
                continue
            _inner = _shape.makeOffsetShape(-_t, 1e-6)
            _shell = _shape.cut(_inner)
            if _open in ("top", "bottom"):
                _b = _shape.optimalBoundingBox()
                _zw = (_b.ZMax - _t) if _open == "top" else _b.ZMin
                _box = Part.makeBox(_b.XLength * 2 + 10, _b.YLength * 2 + 10, _t * 6,
                                    Vector(_b.XMin - _b.XLength / 2 - 5, _b.YMin - _b.YLength / 2 - 5, _zw - (_t * 6 if _open == "bottom" else 0)))
                _shell = _shell.cut(_box)
            _shape = _shell
        elif _k == "pattern_linear":
            _base = _shape
            _d = _v3(_op["delta"])
            for _i in range(1, int(_op["count"])):
                _base = _base.fuse(_shape.translated(Vector(_d.x * _i, _d.y * _i, _d.z * _i)))
            _shape = _base
        elif _k == "pattern_circular":
            _base = _shape
            _ax = _dir(_op.get("axis"), (0.0, 0.0, 1.0))
            _ctr = _v3(_op.get("at"))
            _n = int(_op["count"])
            _ang = float(_op.get("angle", 360.0))
            _step = _ang / _n if abs(_ang) >= 359.999 else _ang / max(_n - 1, 1)
            for _i in range(1, _n):
                _base = _base.fuse(_shape.rotate(_ctr, _ax, _step * _i))
            _shape = _base
        elif _k == "translate":
            _shape = _shape.translated(_v3(_op["v"]))
        elif _k == "rotate":
            _shape = _shape.rotate(_v3(_op.get("at")), _dir(_op.get("axis")), float(_op["deg"]))
        elif _k == "mirror":
            _shape = _shape.mirror(_v3(_op.get("at")), _dir(_op.get("normal")))
        elif _k == "hole":
            raise RuntimeError('hole 不能单独当一个特征：写成 {kind:"cut", with:{kind:"hole", at:[x,y,z], r:r 或 d:d, depth:d}}')
        else:
            _KNOWN = ("box/cylinder/sphere/cone/torus/hole/extrude/revolve/loft/sweep/fuse/cut/common/"
                      "fillet/chamfer/shell/pattern_linear/pattern_circular/translate/rotate/mirror")
            _HINT = {
                "hole": "hole 不能单独当一个特征：写成 {kind:'cut', with:{kind:'hole', at:[x,y,z], r:r, depth:d}}",
                "pocket": "没有 pocket：用 {kind:'cut', with:{kind:'box', ...}} 挖方坑",
                "boolean": "没有 boolean：用 fuse/cut/common",
                "move": "没有 move：用 translate/rotate",
            }
            raise RuntimeError("未知特征：" + str(_k) + "（" + _HINT.get(_k, "可用：" + _KNOWN) + "）")
    except Exception as _e:
        # A failing node must not roll the document back: record it, keep the
        # last good shape, and stop — every later node is blocked by it, which
        # is what a parametric CAD does (the bad feature is the one to fix).
        _shape = _snap
        _errors.append({
            "id": _op.get("_id", "?"),
            "step": _idx + 1,
            "kind": _k,
            "label": _op.get("_label") or "",
            "message": str(_e),
        })
        break
    _executed = _idx + 1
    _vol_by_id[_op.get("_id")] = round(float(_shape.Volume), 3)
    if _CACHE and _idx < len(_CACHE.get("hashes") or []):
        try:
            _p = os.path.join(_CACHE["dir"], "f_%s.brep" % _CACHE["hashes"][_idx])
            if not os.path.exists(_p):
                _tmp = "%s.tmp%d" % (_p, os.getpid())
                _shape.exportBrep(_tmp)
                os.replace(_tmp, _p)
        except Exception:
            pass

if _shape is None:
    raise RuntimeError(_errors[0]["message"] if _errors else "ops 为空：至少给一个图元")
_shape = _shape.removeSplitter()
scene = _shape
__out = {
    "ok": True,
    "features": len(_OPS),
    "cached": _start,
    "computed": max(0, _executed - _start),
    "nodeVolumes": _vol_by_id,
    "volume": round(_shape.Volume, 3),
    "area": round(_shape.Area, 3),
    "faces": len(_shape.Faces),
    "bounds": _bounds(_shape),
    "errors": _errors,
    "executed": _executed,
}
if _EXPORT:
    os.makedirs(os.path.dirname(_EXPORT) or ".", exist_ok=True)
    _shape.exportStep(_EXPORT)
    __out["exported"] = _EXPORT
    __out["bytes"] = os.path.getsize(_EXPORT)
