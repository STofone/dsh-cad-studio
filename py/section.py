_N = {"X": Vector(1.0, 0.0, 0.0), "Y": Vector(0.0, 1.0, 0.0), "Z": Vector(0.0, 0.0, 1.0)}[_AX]
_AT = float(__at)
if not _shapes:
    __out = {"ok": False, "error": "nothing to section"}
else:
    _loops = []
    _wl = []
    _raw = []
    for _s in _shapes:
        try:
            _ws = _s.slice(_N, _AT)
        except Exception as _e:
            _ws = []
        for _w in _ws:
            _wl.append(_w)
            try:
                _pts = _w.discretize(Deflection=0.15)
            except Exception:
                _pts = []
            if len(_pts) < 3:
                continue
            _loops.append(_pts)
            try:
                _a = float(Part.Face(_w).Area)
            except Exception:
                _a = 0.0
            try:
                _p = float(_w.Length)
            except Exception:
                _p = 0.0
            _cen = None
            try:
                _fc = Part.Face(_w).CenterOfMass
                if _AX == "X":
                    _cen = (_fc.y, _fc.z)
                elif _AX == "Y":
                    _cen = (_fc.x, _fc.z)
                else:
                    _cen = (_fc.x, _fc.y)
            except Exception:
                _cen = None
            _raw.append({"pts": _pts, "area": _a, "perimeter": _p, "cen": _cen})

    def _uv(_p, _ax):
        return (_p.y, _p.z) if _ax == "X" else ((_p.x, _p.z) if _ax == "Y" else (_p.x, _p.y))

    def _inside_poly(_q, _poly):
        _x, _y = _q
        _hit = False
        _n = len(_poly)
        for _i in range(_n):
            _x1, _y1 = _poly[_i]
            _x2, _y2 = _poly[(_i + 1) % _n]
            if (_y1 > _y) != (_y2 > _y):
                _xi = _x1 + (_y - _y1) * (_x2 - _x1) / (_y2 - _y1)
                if _x < _xi:
                    _hit = not _hit
        return _hit

    _polys = [[_uv(_p, _AX) for _p in _r["pts"]] for _r in _raw]
    _area = 0.0
    _per = 0.0
    _rings = []
    for _i in range(len(_raw)):
        _q = _polys[_i][0]
        _depth = 0
        for _j in range(len(_polys)):
            if _j != _i and _inside_poly(_q, _polys[_j]):
                _depth += 1
        _hole = (_depth % 2) == 1
        _area += (-_raw[_i]["area"] if _hole else _raw[_i]["area"])
        _per += _raw[_i]["perimeter"]
        if _raw[_i]["cen"] is not None:
            # Area centroid of the section face. Averaging sampled vertices
            # skews towards whichever side got more samples (issue #49: a
            # 100x60 rectangle reported centre [60, 36] instead of [50, 30]).
            _cx, _cy = _raw[_i]["cen"]
        else:
            _n = float(len(_polys[_i]))
            _cx = sum(_p[0] for _p in _polys[_i]) / _n
            _cy = sum(_p[1] for _p in _polys[_i]) / _n
        _rings.append({"area": round(_raw[_i]["area"], 3), "perimeter": round(_raw[_i]["perimeter"], 3),
                       "center": [round(_cx, 2), round(_cy, 2)], "hole": bool(_hole)})
    __out = {"ok": True, "axis": _AX, "at": _AT, "loops": len(_loops),
             "area": round(_area, 3), "perimeter": round(_per, 3), "rings": _rings}
    _svg = __svg
    _dxf = __dxf
    if _svg and _loops:
        # Project the 3D loop points to the plane's 2D coordinates.
        def _uv(_p, _ax):
            return (_p.y, _p.z) if _ax == "X" else ((_p.x, _p.z) if _ax == "Y" else (_p.x, _p.y))
        _flat = []
        _minx = _miny = 1e18; _maxx = _maxy = -1e18
        for _l in _loops:
            _uvs = [_uv(_p, _AX) for _p in _l]
            for _u, _v in _uvs:
                _minx = min(_minx, _u); _maxx = max(_maxx, _u)
                _miny = min(_miny, _v); _maxy = max(_maxy, _v)
            _flat.append(_uvs)
        _pad = 2.0
        _w = (_maxx - _minx) + 2 * _pad or 1.0
        _h = (_maxy - _miny) + 2 * _pad or 1.0
        _parts = ["<svg xmlns='http://www.w3.org/2000/svg' width='%.2fmm' height='%.2fmm' viewBox='0 0 %.2f %.2f'>" % (_w, _h, _w, _h)]
        _parts.append("<g fill='none' stroke='black' stroke-width='0.2'>")
        for _uvs in _flat:
            _d = " ".join("%.3f,%.3f" % (_u - _minx + _pad, (_maxy - _v) + _pad) for _u, _v in _uvs)
            _parts.append("<polygon points='%s'/>" % _d)
        _parts.append("</g></svg>")
        _dir = os.path.dirname(_svg)
        if _dir:
            os.makedirs(_dir, exist_ok=True)
        _write_text(_svg, "\n".join(_parts))
        __out["svg"] = _svg
        __out["svg_size"] = [round(_w, 2), round(_h, 2)]
    if _wl and _svg is None and _dxf:
        import importDXF
        importDXF.export([Part.makeCompound(_wl)], _dxf)
        __out["dxf"] = _dxf
