_problems = []
_items = []
if not _shapes:
    _problems.append("没有实体：%s 里读不出任何 shape" % locals().get("__label", "文件"))
for _i, _s in enumerate(_shapes):
    _vol = float(_s.Volume or 0.0)
    _shells = list(_s.Shells)
    _open = []
    for _k, _sh in enumerate(_shells):
        try:
            if not _sh.isClosed():
                _open.append(_k)
        except Exception:
            pass
    # Boundary/non-manifold edges: a watertight solid has exactly two faces per
    # edge. One ancestor means a hole in the skin, three or more means a T-joint
    # that confuses slicers -- both are invisible in a volume or a face count.
    # A seam is the parametric edge where a closed surface (a cylinder's u
    # wrap) joins to itself: it belongs to exactly one face, but it is not a
    # hole in the skin. Counting it as boundary made every drilled part fail
    # (issue #49: 4 holes -> "4 boundary/non-manifold edges").
    def _is_seam(_e):
        # A seam is an edge that sits on the parametric wrap (u or v boundary)
        # of a face whose surface is closed in that direction: it belongs to
        # one face but is not a hole in the skin. Judge it by the surface
        # parameter at the edge midpoint against the face's parameter range,
        # instead of guessing from the curve type — that missed torus and
        # BSpline/cone seams (issue #56: mug reported boundary edges).
        try:
            _faces = _s.ancestorsOfType(_e, Part.Face)
            if len(_faces) != 1:
                return False
            _f = _faces[0]
            _sf = getattr(_f, "Surface", None)
            if _sf is None:
                return False
            _pr = _f.ParameterRange
            try:
                _p = _e.valueAt((_e.FirstParameter + _e.LastParameter) * 0.5)
            except Exception:
                _p = _e.Curve.value((_e.FirstParameter + _e.LastParameter) * 0.5)
            _u, _v = _sf.parameter(_p)
            _eps_u = 1e-4 * max(1.0, abs(_pr[1] - _pr[0]))
            _eps_v = 1e-4 * max(1.0, abs(_pr[3] - _pr[2]))
            _on_u = abs(_u - _pr[0]) < _eps_u or abs(_u - _pr[1]) < _eps_u
            _on_v = abs(_v - _pr[2]) < _eps_v or abs(_v - _pr[3]) < _eps_v
            if _on_u and _sf.isUClosed():
                return True
            if _on_v and _sf.isVClosed():
                return True
            return False
        except Exception:
            return False
    _nm = 0
    _bd = 0
    try:
        for _e in _s.Edges:
            _n = len(_s.ancestorsOfType(_e, Part.Face))
            if _n == 2:
                continue
            if _n == 1 and _is_seam(_e):
                continue
            if _n == 1:
                _bd += 1
            else:
                _nm += 1
    except Exception:
        _nm = -1
    # Opt-in thin wall (#46 item 46.4): parallel opposite planar faces closer
    # than minWall. Plane pairs are cheap; the shared-patch condition is a bbox
    # overlap (necessary, not sufficient), so the message says 疑似, not 确定.
    _thin = []
    if __wall > 0.0:
        _planes = []
        for _f in _s.Faces:
            try:
                if type(_f.Surface).__name__ != "Plane":
                    continue
                _n = _f.normalAt(0.001, 0.001)
                _planes.append((_n, _n.dot(_f.CenterOfMass), _f.BoundBox))
            except Exception:
                continue
        if len(_planes) > 800:
            _planes = []
        for _a in range(len(_planes)):
            if len(_thin) >= 20:
                break
            _n1, _d1, _b1 = _planes[_a]
            for _b in range(_a + 1, len(_planes)):
                _n2, _d2, _b2 = _planes[_b]
                if _n1.dot(_n2) > -0.999:
                    continue
                _gap = abs(_d1 + _d2)
                if _gap <= 1e-9 or _gap >= __wall:
                    continue
                # Facing patches only: overlap the two bounding boxes on the two
                # axes lying IN the wall, not on the normal axis (they are apart
                # there by construction -- a plain 3-axis AABB test excluded
                # every real pair, found while testing a 0.4 mm plate).
                _facing = True
                for _k in range(3):
                    if abs(_n1[_k]) > 0.5:
                        continue
                    _lo1 = _b1.XMin if _k == 0 else (_b1.YMin if _k == 1 else _b1.ZMin)
                    _hi1 = _b1.XMax if _k == 0 else (_b1.YMax if _k == 1 else _b1.ZMax)
                    _lo2 = _b2.XMin if _k == 0 else (_b2.YMin if _k == 1 else _b2.ZMin)
                    _hi2 = _b2.XMax if _k == 0 else (_b2.YMax if _k == 1 else _b2.ZMax)
                    if _hi1 < _lo2 or _hi2 < _lo1:
                        _facing = False
                        break
                if not _facing:
                    continue
                _thin.append(round(_gap, 3))
    _item = {
        "index": _i,
        "type": str(_s.ShapeType),
        "nonManifoldEdges": _nm,
        "boundaryEdges": _bd,
        "volume": round(_vol, 3),
        "area": round(float(_s.Area or 0.0), 3),
        "solids": len(_s.Solids),
        "shells": len(_shells),
        "faces": len(_s.Faces),
        "edges": len(_s.Edges),
        "valid": bool(_s.isValid()),
        "closed": not _open,
        "thinWalls": _thin,
    }
    _items.append(_item)
    _tag = "shape #%d" % _i
    if abs(_vol) <= __floor:
        _problems.append("%s 体积为零（%.6f mm3）：面在，实体不在" % (_tag, _vol))
    if not _item["valid"]:
        _problems.append("%s 几何无效（OCC isValid=false），后续布尔/导出可能失败" % _tag)
    if len(_s.Solids) == 0:
        _problems.append("%s 没有实体（只有面/壳）" % _tag)
    if _open:
        _problems.append("%s 有 %d 个外壳未闭合：不是水密体，打印/布尔会漏" % (_tag, len(_open)))
    if _bd > 0:
        _problems.append("%s 有 %d 条边界边（正常实体每条边恰有 2 个面）" % (_tag, _bd))
    if _nm > 0:
        _problems.append("%s 有 %d 条非流形边（超过 2 个面共用）" % (_tag, _nm))
    if _thin:
        _problems.append("%s 有疑似薄壁：%s mm 的平行平面间距（%d 处，见 solids[].thinWalls）" % (
            _tag, ",".join(str(x) for x in sorted(set(_thin))), len(_thin)))
__out = {
    "ok": len(_problems) == 0,
    "checked": len(_items),
    "volume": round(sum(float(x.Volume or 0.0) for x in _shapes), 3),
    "problems": _problems,
    "solids": _items,
}
