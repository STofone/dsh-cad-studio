# Shared prelude: helpers every generated FreeCAD script can call.
# Lives in its own module so it can be exercised with freecadcmd outside a
# running DSH host; index.js reads this file verbatim as PRELUDE.
import os

def _write_text(path, text):
    _d = os.path.dirname(path)
    if _d and not os.path.isdir(_d):
        os.makedirs(_d, exist_ok=True)
    with open(path, "w", encoding="utf-8", newline="\n") as _fh:
        _fh.write(text)
import json, math
import Part, Import, FreeCAD
import Mesh, MeshPart  # only used by cad_studio_mesh, but a missing import here fails the whole job
Vector = FreeCAD.Vector

_VIEW_DIRS = {"front": (0.0, -1.0, 0.0), "top": (0.0, 0.0, 1.0), "right": (1.0, 0.0, 0.0)}
# Per view: the linear map from TechDraw raw coordinates to the reading frame,
# scaled by s. projectToSVG emits an inner scale(1,-1) of its own, so these
# coefficients already account for it (getting this wrong mirrors the drawing).
_VIEW_MAT = {"front": (0.0, 1.0, -1.0, 0.0), "top": (1.0, 0.0, 0.0, 1.0), "right": (0.0, -1.0, 1.0, 0.0)}
_VIEW_MINMAX = {"front": ("XMin", "ZMax"), "top": ("XMin", "YMax"), "right": ("YMin", "ZMax")}
_VIEW_EXT = {"front": ("XLength", "ZLength"), "top": ("XLength", "YLength"), "right": ("YLength", "ZLength")}

def _view_ext(view, bb):
    """Upright 2D extent of a view: width along the reading axis, height up."""
    return (getattr(bb, _VIEW_EXT[view][0]), getattr(bb, _VIEW_EXT[view][1]))

def _view_place(view, bb, px, py, s):
    """Placement for a TechDraw.projectToSVG fragment.

    The fragment is already in TechDraw's own (u, v) basis, which is NOT the
    reading basis (front comes out rotated 90 deg and with +Z downward).  Do not
    rewrite the path data: wrap it in one matrix that rotates it upright, then a
    scale that flips SVG's y down, then a translate into the cell.  Path arcs
    survive because nothing here parses path data.
    """
    a, b, c, d = _VIEW_MAT[view]
    minu = getattr(bb, _VIEW_MINMAX[view][0])
    maxv = getattr(bb, _VIEW_MINMAX[view][1])
    # SVG's matrix() takes SIX numbers: a b c d e f.  Emitting only four makes
    # the whole transform invalid and Chromium silently drops it (the drawing
    # then renders at the origin, clipped) -- verified in the browser.
    return "translate(%.4f %.4f) matrix(%.6f %.6f %.6f %.6f 0 0)" % (
        px - minu * s, py + maxv * s, a * s, b * s, c * s, d * s)

def _safe(v):
    # DSH rejects -0 and NaN in tool output; FreeCAD hands both out freely.
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            return None
        return 0.0 if v == 0 else v
    if isinstance(v, (list, tuple)):
        return [_safe(x) for x in v]
    if isinstance(v, dict):
        return {str(k): _safe(x) for k, x in v.items()}
    return v

def _bounds(shape):
    b = shape.optimalBoundingBox()
    return {"x": [b.XMin, b.XMax], "y": [b.YMin, b.YMax], "z": [b.ZMin, b.ZMax], "diagonal": b.DiagonalLength}

def _mesh(shape, deflection=0.25):
    # Tessellate face by face: a single shape-wide tessellation shares vertices
    # between a flat face and the curved face it meets, so the viewer's smoothed
    # normals bleed across the edge and paint a dark fan over flat surfaces.
    # Duplicating the seam keeps each face's normals its own while a curved face
    # (hole wall, fillet) still shares its vertices and stays smooth.
    verts = []
    tris = []
    for face in shape.Faces:
        try:
            fv, ff = face.tessellate(deflection)
        except Exception:
            continue
        base = len(verts) // 3
        for p in fv:
            verts.extend((p.x, p.y, p.z))
        for f in ff:
            tris.extend((base + f[0], base + f[1], base + f[2]))
    return {"verts": verts, "tris": tris}

def describe(path):
    shape = Part.Shape()
    shape.read(path)
    mesh = _mesh(shape)
    return {
        "path": path,
        "volume": round(shape.Volume, 3),
        "area": round(shape.Area, 3),
        "bounds": _bounds(shape),
        "faces": len(shape.Faces),
        "triangles": len(mesh["tris"]) // 3,
    }
