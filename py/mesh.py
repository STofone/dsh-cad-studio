if not _shapes:
    __out = {"ok": False, "error": "nothing to mesh"}
else:
    _body = _shapes[0] if len(_shapes) == 1 else Part.makeCompound(_shapes)
    _m = MeshPart.meshFromShape(Shape=_body, LinearDeflection=__defl, AngularDeflection=__ang, Relative=False)
    _before = {"facets": int(_m.CountFacets), "points": int(_m.CountPoints)}
    if __repair:
        _m.removeDuplicatedPoints()
        _m.removeDuplicatedFacets()
        try:
            _m.fixDeformations()
        except Exception:
            pass
        _m.harmonizeNormals()
        _hole_edges = int(round(__hole))
        if _hole_edges > 0:
            _m.fillupHoles(_hole_edges)
    _mid = {"facets": int(_m.CountFacets), "points": int(_m.CountPoints)}
    _decimated = False
    if __size and _m.CountFacets > __size:
        _m.decimate(__size)
        _decimated = True
    _m.write(__target)
    import os
    _bb = _body.optimalBoundingBox()
    __out = {
        "ok": True,
        "target": __target,
        "bytes": int(os.path.getsize(__target)),
        "facets": int(_m.CountFacets),
        "points": int(_m.CountPoints),
        "before": _before,
        "afterRepair": _mid,
        "decimated": _decimated,
        "repaired": __repair,
        "bbox": [round(_bb.XLength, 2), round(_bb.YLength, 2), round(_bb.ZLength, 2)],
    }
