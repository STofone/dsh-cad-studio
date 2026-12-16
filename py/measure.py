if not _shapes:
    __out = {"ok": False, "error": "nothing to measure"}
else:
    # Bounds must cover every shape in the input: an assembly arrives as one
    # shape per instance, and reading only the first reports the wrong extent.
    _s = _shapes[0] if len(_shapes) == 1 else Part.makeCompound(_shapes)
    _bb = _s.optimalBoundingBox()
    _c = getattr(_s, "CenterOfMass", None) or _bb.Center
    __out = {
        "ok": True,
        "volume": round(sum(x.Volume for x in _shapes), 3),
        "area": round(sum(x.Area for x in _shapes), 3),
        "bounds": {"x": [round(_bb.XMin, 3), round(_bb.XMax, 3)], "y": [round(_bb.YMin, 3), round(_bb.YMax, 3)], "z": [round(_bb.ZMin, 3), round(_bb.ZMax, 3)]},
        "size": [round(_bb.XLength, 3), round(_bb.YLength, 3), round(_bb.ZLength, 3)],
        "centroid": [round(_c.x, 3), round(_c.y, 3), round(_c.z, 3)],
        "faces": sum(len(x.Faces) for x in _shapes),
        "edges": sum(len(x.Edges) for x in _shapes),
    }
    _rho = float(__rho)
    if _rho > 0:
        # volume is mm3; 1000 mm3 = 1 cm3, density is g/cm3
        __out["density_g_cm3"] = _rho
        __out["mass_g"] = round(sum(x.Volume for x in _shapes) / 1000.0 * _rho, 3)
    if __pair:
        __out["distance"] = round((FreeCAD.Vector(__from) - FreeCAD.Vector(__to)).Length, 3)
