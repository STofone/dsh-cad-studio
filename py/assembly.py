_shapes = []
_SKIPPED = []
# Per-instance world bbox (after the solved pose): the sheet draws balloons on
# these and the BOM table counts parts, so both need the placed geometry, not
# the saved base pose (issue #42).
_INSTS = []
_PART_ORDER = []
for _it in _ITEMS:
    _p = _it.get("path") or ""
    if not _p or not os.path.exists(_p):
        _SKIPPED.append(_p)
        continue
    _s = Part.Shape()
    _s.read(_p)
    _r = _it["rot"]; _t = _it["translate"]
    _m = FreeCAD.Matrix(_r[0], _r[1], _r[2], _t[0],
                        _r[3], _r[4], _r[5], _t[1],
                        _r[6], _r[7], _r[8], _t[2],
                        0.0, 0.0, 0.0, 1.0)
    _s.transformShape(_m)
    _shapes.append(_s)
    _b = _s.optimalBoundingBox()
    _INSTS.append({"name": _it.get("name"), "part": _it.get("part"),
                   "min": [round(_b.XMin, 3), round(_b.YMin, 3), round(_b.ZMin, 3)],
                   "max": [round(_b.XMax, 3), round(_b.YMax, 3), round(_b.ZMax, 3)]})
    if _it.get("part") not in _PART_ORDER:
        _PART_ORDER.append(_it.get("part"))
if _SKIPPED:
    # Placing what is left would export a half assembly, and the caller would
    # only find out downstream (#54.5). Name the unreadable files instead.
    raise RuntimeError("装配有 %d 个零件文件读不到，拒绝导出半成品：%s" % (len(_SKIPPED), ", ".join(_SKIPPED[:5])))
if not _shapes:
    __out = {"ok": False, "error": "这个装配的零件文件都读不到：" + ", ".join(_SKIPPED)}
else:
    _BOMROWS = []
    for _i, _name in enumerate(_PART_ORDER):
        _BOMROWS.append({"no": _i + 1, "name": _name,
                         "qty": sum(1 for _x in _INSTS if _x["part"] == _name)})
