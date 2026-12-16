if not os.path.exists(_p):
    __out = {"ok": True, "path": _p, "exists": False}
else:
    _s = Part.Shape()
    _s.read(_p)
    __out = {"ok": True, "path": _p, "exists": True, "bytes": os.path.getsize(_p),
             "solids": len(_s.Solids), "faces": len(_s.Faces), "shells": len(_s.Shells),
             "volume": round(_s.Volume, 3), "valid": bool(_s.isValid())}
