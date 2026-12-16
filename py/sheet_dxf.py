import os, TechDraw
_doc = FreeCAD.newDocument("sheet")
_obj = _doc.addObject("Part::Feature", "S")
_obj.Shape = _shapes[0] if len(_shapes) == 1 else Part.makeCompound(_shapes)
_page = _doc.addObject("TechDraw::DrawPage", "Page")
for _v, _dir in (("front", (0, -1, 0)), ("top", (0, 0, 1)), ("right", (1, 0, 0))):
    _view = _doc.addObject("TechDraw::DrawViewPart", "V" + _v)
    _page.addView(_view)
    _view.Source = [_obj]
    _view.Direction = _dir
_doc.recompute()
_side = __side
os.makedirs(os.path.dirname(_side) or ".", exist_ok=True)
TechDraw.writeDXFPage(_page, _side)
__out = {"ok": True, "path": _side, "bytes": os.path.getsize(_side)}
