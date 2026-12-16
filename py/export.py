if not _shapes:
    __out = {"ok": False, "error": "nothing to export: pass a source path or bind scene / export_shapes"}
else:
    import os
    _target = __target
    _fmt = _target.rsplit(".", 1)[-1].lower()
    os.makedirs(os.path.dirname(_target) or ".", exist_ok=True)
    # Flatten to solids so a volume threshold can drop dust (round wires, tiny
    # fillets) that would otherwise dominate the file size.
    _solids = []
    for _s in _shapes:
        _solids.extend(list(_s.Solids) or [_s])
    _minv = __minv
    _UNIFY = __unify
    _kept = [x for x in _solids if x.Volume >= _minv] if _minv > 0 else _solids
    if not _kept:
        raise RuntimeError("no solids left after minVolume=%.3f (smallest %.3f)" % (_minv, min((x.Volume for x in _solids), default=0.0)))
    _shapes = _kept
    if _UNIFY:
        _unified = []
        for _s in _shapes:
            try:
                _unified.append(_s.removeSplitter() if hasattr(_s, "removeSplitter") else _s)
            except Exception:
                _unified.append(_s)
        _shapes = _unified
    if _fmt in ("step", "stp"):
        # Part.export([shape]) writes a 1.6 KB STEP that reads back as a NULL shape;
        # Shape.exportStep / compound exportStep is the API that produces a valid file.
        Part.makeCompound(_shapes).exportStep(_target)
    elif _fmt == "brep":
        _shapes[0].exportBrep(_target)
    elif _fmt in ("iges", "igs"):
        Part.makeCompound(_shapes).exportIges(_target)
    elif _fmt == "stl":
        # Mesh.export rejects doc-less meshes in FreeCAD 0.20, so emit ASCII STL here.
        _lines = []
        for _s in _shapes:
            _verts, _facets = _s.tessellate(0.2)
            _lines.append("solid cad_studio")
            for _f in _facets:
                _a, _b, _c = (_verts[i] for i in _f)
                _lines.append("facet normal 0 0 0\n outer loop")
                for _p in (_a, _b, _c):
                    _lines.append("  vertex %r %r %r" % (_p.x, _p.y, _p.z))
                _lines.append(" endloop\nendfacet")
            _lines.append("endsolid cad_studio")
        _write_text(_target, "\n".join(_lines) + "\n")
    else:
        raise RuntimeError("unsupported export format: ." + _fmt + " (use .step/.stp/.brep/.iges/.igs/.stl)")
    _stl = None
    if __also:
        _stl = os.path.splitext(_target)[0] + ".stl"
        _lines = []
        for _s in _shapes:
            _verts, _facets = _s.tessellate(0.2)
            for _f in _facets:
                _a, _b, _c = (_verts[i] for i in _f)
                _lines.append("facet normal 0 0 0\n outer loop")
                for _p in (_a, _b, _c):
                    _lines.append("  vertex %r %r %r" % (_p.x, _p.y, _p.z))
                _lines.append(" endloop\nendfacet")
        _write_text(_stl, "solid cad_studio\n" + "\n".join(_lines) + "\nendsolid cad_studio\n")
    __out = {"ok": True, "path": _target, "format": _fmt, "bytes": os.path.getsize(_target),
             "solids": len(_shapes), "volume": round(sum(float(x.Volume) for x in _shapes), 3),
             "sourceSolids": len(_solids), "sourceVolume": round(sum(float(x.Volume) for x in _solids), 3),
             "filtered": len(_solids) - len(_shapes),
             "faces": sum(len(x.Faces) for x in _shapes),
             "shells": sum(len(x.Shells) for x in _shapes)}
    # A geometry fingerprint: identical bytes are not identical geometry (the STEP
    # header carries a timestamp), so compare these four numbers instead of md5.
    __out["fingerprint"] = {"solids": __out["solids"], "faces": __out["faces"],
                            "shells": __out["shells"], "volume": __out["volume"]}
    if _stl:
        __out["stl"] = {"path": _stl, "bytes": os.path.getsize(_stl)}
