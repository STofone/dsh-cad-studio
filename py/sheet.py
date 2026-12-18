import os, re, TechDraw
_SIZES = {"A4": (297.0, 210.0), "A3": (420.0, 297.0), "A2": (594.0, 420.0)}
_M = 10.0
_TBW, _TBH = 180.0, 40.0
_GAP = 26.0
_MAT = json.loads(__mat)

def _esc(t):
    return str(t).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

if not _shapes:
    __out = {"ok": False, "error": "nothing to draw: pass a source path, a model, or bind scene / export_shapes"}
else:
    _shape = _shapes[0] if len(_shapes) == 1 else Part.makeCompound(_shapes)
    _SW, _SH = _SIZES.get(str(__size).upper(), _SIZES["A3"])
    _wanted = [v for v in __wanted if v in _VIEW_DIRS] or ["front", "top", "right"]
    _bb = _shape.optimalBoundingBox()
    _views = {}
    _missing = []
    for _v in _wanted:
        if _v not in _VIEW_DIRS:
            _missing.append(_v)
            continue
        _views[_v] = {"ext": _view_ext(_v, _bb), "dir": _VIEW_DIRS[_v],
                      "frag": TechDraw.projectToSVG(_shape, FreeCAD.Vector(*_VIEW_DIRS[_v]))}
    if _missing:
        __out = {"ok": False, "error": "无法为这些视图找到保持手性的投影方向：" + ", ".join(_missing)}
    else:
        _avail_w = _SW - 2 * _M
        _FRAME = bool(__frame)
        _avail_h = _SH - 2 * _M - ((_TBH + 6.0) if _FRAME else 0.0)
        _first = str(__projection).lower() != "third"
        # Layout gaps and margins are drawing millimetres, not model units: a
        # small scale used to shrink the gap along with the views while labels
        # and dimension text stayed fixed, so at 1:1.5/A4 they collided with the
        # frame and each other (issue #56 item 5).
        _PAD_L = 1.0
        _PAD_R = 14.0
        _PAD_T = 10.0
        _PAD_B = 16.0
        _GAP_X = 18.0
        _GAP_Y = 20.0
        _CAV_W = max(_avail_w - _PAD_L - _PAD_R, 1.0)
        _CAV_H = max(_avail_h - _PAD_T - _PAD_B, 1.0)

        def _cell_pos(_v):
            _fw, _fh = _views["front"]["ext"] if "front" in _views else (0.0, 0.0)
            if _v == "front":
                return (0.0, 0.0)
            if _v == "top":
                return (0.0, _fh * _scale + _GAP_Y) if _first else (0.0, -(_views[_v]["ext"][1] * _scale + _GAP_Y))
            return (_fw * _scale + _GAP_X, 0.0) if not _first else (-(_views[_v]["ext"][0] * _scale + _GAP_X), 0.0)

        def _cells_at(_s):
            _c = {}
            for _v in _wanted:
                _w, _h = _views[_v]["ext"]
                _x, _y = _cell_pos(_v)
                _c[_v] = (_x, _y, _w * _s, _h * _s)
            return _c

        _fw0, _fh0 = _views["front"]["ext"] if "front" in _views else (0.0, 0.0)
        _n_top = 1 if "top" in _wanted else 0
        _n_right = 1 if "right" in _wanted else 0
        _model_w = _fw0 + ((_views["right"]["ext"][0]) if _n_right else 0.0)
        _model_h = _fh0 + ((_views["top"]["ext"][1]) if _n_top else 0.0)
        _fit = min((_CAV_W - _n_right * _GAP_X) / max(_model_w, 1e-6),
                   (_CAV_H - _n_top * _GAP_Y) / max(_model_h, 1e-6))
        # GB/T 14690 (ISO 5455) scales: preferred 1:1, 1:2, 1:5, 1:10, 2:1, 5:1
        # plus the allowed intermediate ones (1:1.5, 1:2.5, 1:3, 1:4, 1:6,
        # 2:1.5). A shop rejects anything else — the old fallback handed back
        # 1.1493:1 because it just took whatever fitted (#42).
        _STD = (5.0, 4.0, 2.5, 2.0, 1.5, 1.0, 2.0 / 3.0, 0.5, 0.4, 1.0 / 3.0,
                0.25, 0.2, 1.0 / 6.0, 0.1, 0.05, 0.02)
        def _std_le(limit):
            for _c in _STD:
                if _c <= limit + 1e-9:
                    return _c
            return 0.0
        def _ratio(_s):
            # Shop notation: 1:20 rather than 0.05. The factor stays exact in
            # the result; only the human-readable warning speaks in ratios.
            if abs(_s - 1.0) < 1e-9:
                return "1:1"
            return "1:%g" % round(1.0 / _s, 4) if _s < 1 else "%g:1" % round(_s, 4)
        _given = float(__scale)
        _clipped = False
        _scale_kind = "standard"
        if _given > 0:
            if _given <= _fit + 1e-9:
                _scale = _given
            else:
                # An explicit scale the sheet cannot hold would silently drop a
                # view out of frame; step down to the nearest standard scale.
                _scale = _std_le(_fit)
                _clipped = True
                if _scale <= 0:
                    _scale = _fit
                    _scale_kind = "fit"
        else:
            _scale = 0.0
            for _cand in (2.0, 1.5, 1.0, 2.0 / 3.0, 0.5, 0.4, 1.0 / 3.0, 0.25, 0.2, 1.0 / 6.0, 0.1, 0.05, 0.02):
                if _cand <= _fit:
                    _scale = _cand
                    break
            if _scale <= 0:
                _scale = _fit
                _scale_kind = "fit"

        def _size(view):
            _ex = _views[view]["ext"]
            return (_ex[0] * _scale, _ex[1] * _scale)

        _cells = _cells_at(_scale)
        _minx = min(c[0] for c in _cells.values()); _miny = min(c[1] for c in _cells.values())
        _maxx = max(c[0] + c[2] for c in _cells.values()); _maxy = max(c[1] + c[3] for c in _cells.values())
        _cw = _maxx - _minx
        _ch = _maxy - _miny
        _offx = _M + _PAD_L + (_CAV_W - _cw) / 2.0 - _minx
        _offy = _M + _PAD_T + (_CAV_H - _ch) / 2.0 - _miny

        _views_svg = []; _dims_svg = []; _labels = []; _dim_list = []; _layout = []
        _dims_flag = bool(__dims)
        _dims_default = __dimsDefault
        _draw_dims = (_FRAME if _dims_default else _dims_flag)
        for _v in _wanted:
            _vv = _views[_v]
            _bw, _bh = _vv["ext"]
            _cx, _cy, _w, _h = _cells[_v]
            _px = _cx + _offx; _py = _cy + _offy
            # One matrix per view: rotate the fragment upright and flip SVG's y.
            # Path data is never parsed, so arcs and splines survive intact.
            _lw = 0.25 / max(_scale, 1e-6)
            _frag = re.sub('stroke-width="[^"]*"', 'stroke-width="%r"' % _lw, _vv["frag"])
            _views_svg.append('<g fill="none" stroke="#111" stroke-linejoin="round" stroke-linecap="round" '
                              'transform="%s">%s</g>' % (
                                  _view_place(_v, _bb, _px, _py, _scale), _frag))
            _labels.append('<text x="%r" y="%r" font-size="3.0" fill="#555" font-family="sans-serif" text-anchor="middle">%s</text>' % (
                _px + _w / 2.0, _py - 3.0, {"front": "主视图", "top": "俯视图", "right": "右视图"}.get(_v, _v)))
            _layout.append({"view": _v, "x": round(_px, 2), "y": round(_py, 2),
                            "w": round(_w, 2), "h": round(_h, 2)})
            _wm = round(_bw, 2); _hm = round(_bh, 2)
            _dim_list.append({"view": _v, "width_mm": _wm, "height_mm": _hm})
            if _draw_dims and _w > 1e-6 and _h > 1e-6:
                _yd = _py + _h + 9.0
                _xd = _px + _w + 9.0
                _dims_svg.append('<g stroke="#111" stroke-width="0.25" fill="none">'
                                 '<path d="M %r %r L %r %r" stroke-dasharray="1,1"/>'
                                 '<path d="M %r %r L %r %r" stroke-dasharray="1,1"/>'
                                 '<path d="M %r %r L %r %r"/>'
                                 '<path d="M %r %r L %r %r" stroke-dasharray="1,1"/>'
                                 '<path d="M %r %r L %r %r" stroke-dasharray="1,1"/>'
                                 '<path d="M %r %r L %r %r"/></g>' % (
                                     _px, _py + _h, _px, _yd + 2.0, _px + _w, _py + _h, _px + _w, _yd + 2.0,
                                     _px, _yd, _px + _w, _yd,
                                     _px + _w, _py, _xd + 2.0, _py, _px + _w, _py + _h, _xd + 2.0, _py + _h,
                                     _xd, _py, _xd, _py + _h))
                _dims_svg.append('<text x="%r" y="%r" font-size="3.2" fill="#111" text-anchor="middle" font-family="sans-serif">%s</text>' % (
                    _px + _w / 2.0, _yd + 4.2, _wm))
                _dims_svg.append('<text x="%r" y="%r" font-size="3.2" fill="#111" text-anchor="middle" font-family="sans-serif" transform="rotate(90 %r %r)">%s</text>' % (
                    _xd + 7.0, _py + _h / 2.0, _xd + 7.0, _py + _h / 2.0, _hm))

        # ---- assembly: balloons + BOM table (issue #42, #68 item 3) -------
        _INS = globals().get("_INSTS") or []
        _BROWS = globals().get("_BOMROWS") or []
        _DRAW_BOM = bool(__bom) and bool(_BROWS)
        _bal = []
        _bom = []
        if _DRAW_BOM and _FRAME:
            _BW, _HH, _RH = 132.0, 7.0, 6.0
            _rows = _BROWS[:10]
            _bh = _HH + _RH * len(_rows)
            # Pick the free corner: the BOM must not sit on a view. Bottom-right
            # above the title block is the drawing-standard spot, but a centred
            # view block often owns that rectangle -- score all four corners by
            # overlap area and take the clearest one.
            def _overl(_x, _y):
                _a = 0.0
                for _cell in _cells.values():
                    _vx = _cell[0] + _offx; _vy = _cell[1] + _offy
                    _ox = max(0.0, min(_x + _BW, _vx + _cell[2]) - max(_x, _vx))
                    _oy = max(0.0, min(_y + _bh, _vy + _cell[3]) - max(_y, _vy))
                    _a += _ox * _oy
                return _a
            _spots = [
                (_SW - _M - _BW, (_SH - _M - _TBH) - 6.0 - _bh),
                (_M + 2.0, (_SH - _M - _TBH) - 6.0 - _bh),
                (_SW - _M - _BW, _M + 2.0),
                (_M + 2.0, _M + 2.0),
            ]
            _bx0, _by0 = min(_spots, key=lambda _p2: _overl(*_p2))
            _cols = [12.0, 66.0, 14.0, 22.0, 18.0]
            _bom.append('<g stroke="#111" fill="none" stroke-width="0.4"><rect x="%r" y="%r" width="%r" height="%r"/>' % (_bx0, _by0, _BW, _bh))
            _cum = _bx0
            for _cw in _cols[:-1]:
                _cum += _cw
                _bom.append('<path d="M %r %r L %r %r"/>' % (_cum, _by0, _cum, _by0 + _bh))
            _bom.append('<path d="M %r %r L %r %r"/></g>' % (_bx0, _by0 + _HH, _bx0 + _BW, _by0 + _HH))
            for _i, _h in enumerate(["序号", "名称", "数量", "材料", "备注"]):
                _cxx = _bx0 + sum(_cols[:_i]) + _cols[_i] / 2.0
                _bom.append('<text x="%r" y="%r" font-size="3.2" font-weight="600" fill="#111" text-anchor="middle" font-family="sans-serif">%s</text>' % (_cxx, _by0 + 4.9, _h))
            for _ri, _row in enumerate(_rows):
                _cyy = _by0 + _HH + _ri * _RH + 4.3
                _vals = [str(_row["no"]), _row["name"], str(_row["qty"]), (_MAT.get(_row["name"]) or "-"), ""]
                for _i, _val in enumerate(_vals):
                    _cxx = _bx0 + sum(_cols[:_i]) + _cols[_i] / 2.0
                    _bom.append('<text x="%r" y="%r" font-size="3.0" fill="#111" text-anchor="middle" font-family="sans-serif">%s</text>' % (_cxx, _cyy, _esc(_val)))

        # ---- balloons: clear of geometry, each other, BOM, labels and text ---
        # #70 item 4: labels and dimension text are obstacles too; balloons of
        # one view sit on one side ordered by their anchors, and the side is
        # chosen by (leader crossings * weight + total leader length).
        if _DRAW_BOM:
            _BR = 2.6
            _BCLEAR = 1.2
            _tb_x0 = _SW - _M - _TBW
            _tb_y0 = _SH - _M - _TBH
            _forbid = [(_cells[_v][0] + _offx, _cells[_v][1] + _offy, _cells[_v][2], _cells[_v][3]) for _v in _wanted]
            _forbid.append((_tb_x0, _tb_y0, _TBW, _TBH))
            if _bom:
                _forbid.append((_bx0, _by0, _BW, _bh))
            # View labels (font-size 3.0, text-anchor middle, y = _py - 3.0) and
            # the dimension texts (horizontal under the view, vertical on the
            # right, rotated 90). Approximate text boxes; a balloon that lands
            # on one of these was the "球标贴视图标签" complaint.
            for _v in _wanted:
                _c = _cells[_v]
                _px0 = _c[0] + _offx; _py0 = _c[1] + _offy
                _lab = {"front": "主视图", "top": "俯视图", "right": "右视图"}.get(_v, _v)
                _tw = 3.0 * max(len(_lab), 1) + 1.0
                _forbid.append((_px0 + _c[2] / 2.0 - _tw / 2.0, _py0 - 6.0, _tw, 4.2))
                if _draw_dims and _c[2] > 1e-6 and _c[3] > 1e-6:
                    _vw0, _vh0 = _views[_v]["ext"]
                    _wm0 = round(_vw0, 2); _hm0 = round(_vh0, 2)
                    _yd0 = _py0 + _c[3] + 9.0
                    _xd0 = _px0 + _c[2] + 9.0
                    _dw = 0.62 * 3.2 * len(str(_wm0)) + 1.0
                    _forbid.append((_px0 + _c[2] / 2.0 - _dw / 2.0, _yd0 + 4.2 - 3.2, _dw, 4.2))
                    _dh = 0.62 * 3.2 * len(str(_hm0)) + 1.0
                    _forbid.append((_xd0 + 7.0 - 2.0, _py0 + _c[3] / 2.0 - _dh / 2.0, 4.0, _dh))
            _n_cells = len(_wanted)
            _placed = []
            def _rect_hit(_x, _y, _rect):
                _rx, _ry, _rw, _rh = _rect
                _cx = min(max(_x, _rx), _rx + _rw)
                _cy = min(max(_y, _ry), _ry + _rh)
                _dx = _x - _cx; _dy = _y - _cy
                return (_dx * _dx + _dy * _dy) < (_BR + _BCLEAR) * (_BR + _BCLEAR)
            def _inside_paper(_x, _y):
                return (_M + _BR + _BCLEAR <= _x <= _SW - _M - _BR - _BCLEAR and
                        _M + _BR + _BCLEAR <= _y <= _SH - _M - _BR - _BCLEAR)
            def _free_with(_x, _y, _extra):
                if not _inside_paper(_x, _y):
                    return False
                if any(_rect_hit(_x, _y, _rect) for _rect in _forbid):
                    return False
                _all = _placed + _extra
                return not any(((_x - _px) ** 2 + (_y - _py) ** 2) < (2.0 * _BR + 2.0) ** 2 for _px, _py in _all)
            def _seg_cross(_a, _b, _c, _d):
                def _o(_p, _q, _r):
                    _v = (_q[0] - _p[0]) * (_r[1] - _p[1]) - (_q[1] - _p[1]) * (_r[0] - _p[0])
                    return 0 if abs(_v) < 1e-9 else (1 if _v > 0 else -1)
                _o1 = _o(_a, _b, _c); _o2 = _o(_a, _b, _d); _o3 = _o(_c, _d, _a); _o4 = _o(_c, _d, _b)
                if _o1 * _o2 < 0 and _o3 * _o4 < 0:
                    return True
                # collinear overlap (shared endpoints are not crossings)
                if _o1 == 0 and _o2 == 0:
                    _t = (max(min(_a[0], _b[0]), min(_c[0], _d[0])), min(max(_a[0], _b[0]), max(_c[0], _d[0])))
                    _u = (max(min(_a[1], _b[1]), min(_c[1], _d[1])), min(max(_a[1], _b[1]), max(_c[1], _d[1])))
                    if _t[0] < _t[1] - 1e-9 and _u[0] < _u[1] - 1e-9:
                        return True
                return False
            def _seg_hits_rect(_a, _b, _rect):
                _rx, _ry, _rw, _rh = _rect
                if (_rx <= _a[0] <= _rx + _rw and _ry <= _a[1] <= _ry + _rh) or (_rx <= _b[0] <= _rx + _rw and _ry <= _b[1] <= _ry + _rh):
                    return True
                _p1 = (_rx, _ry); _p2 = (_rx + _rw, _ry); _p3 = (_rx + _rw, _ry + _rh); _p4 = (_rx, _ry + _rh)
                return (_seg_cross(_a, _b, _p1, _p2) or _seg_cross(_a, _b, _p2, _p3)
                        or _seg_cross(_a, _b, _p3, _p4) or _seg_cross(_a, _b, _p4, _p1))
            def _ray_exit(_ax, _ay, _cell, _deg):
                _px0, _py0, _pw, _ph = _cell
                _dx = math.cos(math.radians(_deg)); _dy = math.sin(math.radians(_deg))
                _ts = []
                if _dx > 1e-9: _ts.append((_px0 + _pw - _ax) / _dx)
                elif _dx < -1e-9: _ts.append((_px0 - _ax) / _dx)
                if _dy > 1e-9: _ts.append((_py0 + _ph - _ay) / _dy)
                elif _dy < -1e-9: _ts.append((_py0 - _ay) / _dy)
                _t = min([_t for _t in _ts if _t > 0] or [0.0])
                return _t
            def _anchors_for(_v):
                _cell = (_cells[_v][0] + _offx, _cells[_v][1] + _offy, _cells[_v][2], _cells[_v][3])
                _minu = getattr(_bb, _VIEW_MINMAX[_v][0])
                _maxv = getattr(_bb, _VIEW_MINMAX[_v][1])
                _list = []
                for _ins in _INS:
                    _mn, _mx = _ins["min"], _ins["max"]
                    _u = (_mn[0] + _mx[0]) / 2.0 if _v != "right" else (_mn[1] + _mx[1]) / 2.0
                    _w0 = (_mn[2] + _mx[2]) / 2.0 if _v in ("front", "right") else (_mn[1] + _mx[1]) / 2.0
                    _sx = _cell[0] + (_u - _minu) * _scale
                    _sy = _cell[1] + (_maxv - _w0) * _scale
                    _no = 0
                    for _row in _BROWS:
                        if _row["name"] == _ins["part"]:
                            _no = _row["no"]
                    _list.append((_no, _sx, _sy))
                return _list
            def _side_positions(_v, _side, _list):
                _cell = (_cells[_v][0] + _offx, _cells[_v][1] + _offy, _cells[_v][2], _cells[_v][3])
                _cx0, _cy0, _cw0, _ch0 = _cell
                _gap = _BR + _BCLEAR + 2.0
                _step = 2.0 * _BR + 2.0
                if _side in ("right", "left"):
                    _order = sorted(_list, key=lambda _it: (_it[2], _it[1]))
                    _base = (_cx0 + _cw0 + _gap) if _side == "right" else (_cx0 - _gap)
                    _des = [max(_cy0 + _BR, min(_cy0 + _ch0 - _BR, _it[2])) for _it in _order]
                    for _i in range(1, len(_des)):
                        if _des[_i] < _des[_i - 1] + _step:
                            _des[_i] = _des[_i - 1] + _step
                    _lo = _M + _BR + _BCLEAR
                    _hi = _SH - _M - _BR - _BCLEAR
                    if _des and _des[-1] > _hi:
                        _sh = _des[-1] - _hi
                        _des = [_y - _sh for _y in _des]
                    if _des and _des[0] < _lo:
                        _sh = _lo - _des[0]
                        _des = [_y + _sh for _y in _des]
                    return _order, [(_base, _y) for _y in _des]
                _order = sorted(_list, key=lambda _it: (_it[1], _it[2]))
                _base = (_cy0 + _ch0 + _gap) if _side == "bottom" else (_cy0 - _gap)
                _des = [max(_cx0 + _BR, min(_cx0 + _cw0 - _BR, _it[1])) for _it in _order]
                for _i in range(1, len(_des)):
                    if _des[_i] < _des[_i - 1] + _step:
                        _des[_i] = _des[_i - 1] + _step
                _lo = _M + _BR + _BCLEAR
                _hi = _SW - _M - _BR - _BCLEAR
                if _des and _des[-1] > _hi:
                    _sh = _des[-1] - _hi
                    _des = [_x - _sh for _x in _des]
                if _des and _des[0] < _lo:
                    _sh = _lo - _des[0]
                    _des = [_x + _sh for _x in _des]
                return _order, [(_x, _base) for _x in _des]
            def _leader_obstacles(_v):
                _out = []
                for _i, _ov in enumerate(_wanted):
                    if _ov == _v:
                        continue
                    _out.append((_cells[_ov][0] + _offx, _cells[_ov][1] + _offy, _cells[_ov][2], _cells[_ov][3]))
                _out.extend(_forbid[_n_cells:])
                return _out
            def _try_side(_v, _side, _list):
                _order, _pos = _side_positions(_v, _side, _list)
                _trial = []
                for _it, (_bx, _by) in zip(_order, _pos):
                    if _free_with(_bx, _by, _trial):
                        _trial.append((_bx, _by)); continue
                    _found = None
                    for _k in range(1, 90):
                        _d = _k * 1.5
                        for _sign in (1, -1):
                            _nx, _ny = (_bx, _by + _sign * _d) if _side in ("right", "left") else (_bx + _sign * _d, _by)
                            if _free_with(_nx, _ny, _trial):
                                _found = (_nx, _ny); break
                        if _found:
                            break
                    if not _found:
                        _cell = (_cells[_v][0] + _offx, _cells[_v][1] + _offy, _cells[_v][2], _cells[_v][3])
                        _cxx = _cell[0] + _cell[2] / 2.0; _cyy = _cell[1] + _cell[3] / 2.0
                        for _ring in (4.0, 10.0, 18.0, 28.0, 40.0, 56.0, 76.0):
                            for _deg in range(0, 360, 15):
                                _rad = max(_cell[2], _cell[3]) / 2.0 + _BR + _BCLEAR + _ring
                                _nx = _cxx + _rad * math.cos(math.radians(_deg))
                                _ny = _cyy + _rad * math.sin(math.radians(_deg))
                                if _free_with(_nx, _ny, _trial):
                                    _found = (_nx, _ny); break
                            if _found:
                                break
                    if not _found:
                        return None
                    _trial.append(_found)
                _segs = [((_it[1], _it[2]), _b) for _it, _b in zip(_order, _trial)]
                _length = sum(math.hypot(_b[0] - _it[1], _b[1] - _it[2]) for _it, _b in zip(_order, _trial))
                _cross = 0
                for _i in range(len(_segs)):
                    for _j in range(_i + 1, len(_segs)):
                        if _seg_cross(_segs[_i][0], _segs[_i][1], _segs[_j][0], _segs[_j][1]):
                            _cross += 1
                _hits = 0
                _obs = _leader_obstacles(_v)
                for _seg in _segs:
                    for _rect in _obs:
                        if _seg_hits_rect(_seg[0], _seg[1], _rect):
                            _hits += 1
                return (_cross * 500.0 + _hits * 100.0 + _length, _order, _trial)
            for _v in _wanted:
                _list = _anchors_for(_v)
                if not _list:
                    continue
                _best = None
                for _side in ("right", "left", "top", "bottom"):
                    _cand = _try_side(_v, _side, _list)
                    if _cand is not None and (_best is None or _cand[0] < _best[0]):
                        _best = _cand
                if _best is None:
                    # last resort: keep the old ring search around the view box
                    _cell = (_cells[_v][0] + _offx, _cells[_v][1] + _offy, _cells[_v][2], _cells[_v][3])
                    _cxx = _cell[0] + _cell[2] / 2.0; _cyy = _cell[1] + _cell[3] / 2.0
                    _order = _list; _trial = []
                    for _it in _order:
                        _found = None
                        for _ring in (4.0, 10.0, 18.0, 28.0, 40.0, 56.0, 76.0):
                            for _deg in range(0, 360, 15):
                                _rad = max(_cell[2], _cell[3]) / 2.0 + _BR + _BCLEAR + _ring
                                _nx = _cxx + _rad * math.cos(math.radians(_deg))
                                _ny = _cyy + _rad * math.sin(math.radians(_deg))
                                if _free_with(_nx, _ny, _trial):
                                    _found = (_nx, _ny); break
                            if _found:
                                break
                        _trial.append(_found or (_it[1] + 9.0, _it[2] - 9.0))
                else:
                    _order, _trial = _best[1], _best[2]
                for _it, (_bx, _by) in zip(_order, _trial):
                    _placed.append((_bx, _by))
                    _no, _sx, _sy = _it
                    _bal.append('<g data-bom-ref="%d" stroke="#111" fill="none" stroke-width="0.3">'
                                '<path d="M %r %r L %r %r"/><circle cx="%r" cy="%r" r="2.6"/></g>'
                                '<text x="%r" y="%r" font-size="3.0" fill="#111" text-anchor="middle" font-family="sans-serif">%d</text>' % (
                                    _no, _sx, _sy, _bx, _by, _bx, _by, _bx, _by + 1.05, _no))

        # ---- single part: hole centre marks + one callout per diameter -----
        _holes = []
        _hsvg = []
        if bool(__holes) and not _INS:
            _seen = {}
            for _v in _wanted:
                _vd = FreeCAD.Vector(*_VIEW_DIRS[_v])
                _minu = getattr(_bb, _VIEW_MINMAX[_v][0])
                _maxv = getattr(_bb, _VIEW_MINMAX[_v][1])
                _px0 = _cells[_v][0] + _offx; _py0 = _cells[_v][1] + _offy
                for _f in _shape.Faces:
                    _surf = getattr(_f, "Surface", None)
                    if _surf is None or _surf.__class__.__name__ != "Cylinder":
                        continue
                    if abs(_surf.Axis.dot(_vd)) < 0.999:
                        continue
                    _r = float(_surf.Radius)
                    if _r <= 1e-6:
                        continue
                    _c = _surf.Center
                    _ax = _surf.Axis
                    # A full cylinder only. isUClosed() is true even for the
                    # quarter patch a corner fillet leaves behind, so compare
                    # the face area with 2*pi*r*h instead (issue #49: r8 corner
                    # fillets came out as "Ø16 通孔").
                    try:
                        _fb = _f.BoundBox
                        _h = (_fb.XLength * abs(_ax.x) + _fb.YLength * abs(_ax.y) + _fb.ZLength * abs(_ax.z))
                        _want_area = 2.0 * 3.141592653589793 * _r * _h
                        if _h <= 1e-9 or abs(float(_f.Area) - _want_area) > 1e-3 * _want_area:
                            continue
                    except Exception:
                        continue
                    # Through only: a line down the axis must cross air the
                    # whole way. A blind cavity has material under its floor,
                    # and a cup's inner wall is capped by its base.
                    try:
                        _t0 = 1e18
                        _t1 = -1e18
                        for _cx3 in (_bb.XMin, _bb.XMax):
                            for _cy3 in (_bb.YMin, _bb.YMax):
                                for _cz3 in (_bb.ZMin, _bb.ZMax):
                                    _t = (_cx3 - _c.x) * _ax.x + (_cy3 - _c.y) * _ax.y + (_cz3 - _c.z) * _ax.z
                                    _t0 = min(_t0, _t)
                                    _t1 = max(_t1, _t)
                        _through = True
                        for _k in range(21):
                            _t = _t0 - 0.5 + (_t1 - _t0 + 1.0) * _k / 20.0
                            _p = Vector(_c.x + _ax.x * _t, _c.y + _ax.y * _t, _c.z + _ax.z * _t)
                            if _shape.isInside(_p, 1e-6, True):
                                _through = False
                                break
                    except Exception:
                        _through = False
                    if not _through:
                        continue
                    _u = _c.x if _v != "right" else _c.y
                    _w0 = _c.z if _v in ("front", "right") else _c.y
                    _sx = _px0 + (_u - _minu) * _scale
                    _sy = _py0 + (_maxv - _w0) * _scale
                    _key = (_v, round(_sx, 1), round(_sy, 1))
                    if _key in _seen:
                        continue
                    _seen[_key] = True
                    _cl = 2.4
                    _hsvg.append('<g stroke="#111" fill="none" stroke-width="0.2"><path d="M %r %r L %r %r"/><path d="M %r %r L %r %r"/></g>' % (
                        _sx - _cl, _sy, _sx + _cl, _sy, _sx, _sy - _cl, _sx, _sy + _cl))
                    _holes.append({"view": _v, "x": round(_sx, 2), "y": round(_sy, 2), "diameter": round(2.0 * _r, 2), "through": True})
            # one callout per (view, diameter) rounded to 0.1 mm
            _groups = {}
            for _h in _holes:
                _k = (_h["view"], round(_h["diameter"], 1))
                _groups[_k] = _groups.get(_k, 0) + 1
            _ci = 0
            for (_hv, _hd), _n in sorted(_groups.items()):
                _cell = _cells.get(_hv)
                if not _cell:
                    continue
                _cx0 = _cell[0] + _offx + _cell[2] + 4.0
                _cy0 = _cell[1] + _offy + 6.0 + _ci * 5.0
                _txt = "%d×Ø%g 通孔" % (_n, _hd)
                _hsvg.append('<text x="%r" y="%r" font-size="3.0" fill="#111" font-family="sans-serif">%s</text>' % (_cx0, _cy0, _esc(_txt)))
                _ci += 1

        _frame = ('<g stroke="#111" fill="none" stroke-width="0.5">'
                  '<rect x="%r" y="%r" width="%r" height="%r"/>'
                  '<rect x="%r" y="%r" width="%r" height="%r"/></g>' % (
                      _M, _M, _SW - 2 * _M, _SH - 2 * _M,
                      _M + 2.0, _M + 2.0, _SW - 2 * _M - 4.0, _SH - 2 * _M - 4.0))
        _tb_x = _SW - _M - _TBW
        _tb_y = _SH - _M - _TBH
        _title = str(__titleText) or os.path.splitext(os.path.basename(__target))[0]
        _number = str(__number)
        _material = str(__material)
        if _INS and not _material:
            # An assembly has no single material: point at the per-part BOM
            # instead of a misleading "-" (issue #49 minor item).
            _material = "见明细表"
        _scale_txt = ("1:%g" % round(1.0 / _scale, 4)) if _scale < 1.0 else (("%g:1" % _scale) if _scale > 1.0 else "1:1")
        _tb = ['<g stroke="#111" fill="none" stroke-width="0.4">'
               '<rect x="%r" y="%r" width="%r" height="%r"/>'
               '<path d="M %r %r L %r %r"/><path d="M %r %r L %r %r"/><path d="M %r %r L %r %r"/></g>' % (
                   _tb_x, _tb_y, _TBW, _TBH,
                   _tb_x, _tb_y + 12.0, _tb_x + _TBW, _tb_y + 12.0,
                   _tb_x, _tb_y + 24.0, _tb_x + _TBW, _tb_y + 24.0,
                   _tb_x + 100.0, _tb_y + 12.0, _tb_x + 100.0, _tb_y + _TBH)]
        _tb.append('<text x="%r" y="%r" font-size="4.4" font-weight="600" fill="#111" font-family="sans-serif">%s</text>' % (
            _tb_x + 3.0, _tb_y + 8.4, _title.replace("&", "&amp;").replace("<", "&lt;")))
        _tb.append('<text x="%r" y="%r" font-size="3.2" fill="#333" font-family="sans-serif">图号 %s</text>' % (
            _tb_x + 3.0, _tb_y + 19.4, (_number or "-")))
        _tb.append('<text x="%r" y="%r" font-size="3.2" fill="#333" font-family="sans-serif">材料 %s</text>' % (
            _tb_x + 3.0, _tb_y + 31.4, (_material or "-")))
        _tb.append('<text x="%r" y="%r" font-size="3.2" fill="#333" font-family="sans-serif">比例 %s</text>' % (
            _tb_x + 103.0, _tb_y + 19.4, _scale_txt))
        _tb.append('<text x="%r" y="%r" font-size="3.2" fill="#333" font-family="sans-serif">图幅 %s · 单位 mm</text>' % (
            _tb_x + 103.0, _tb_y + 31.4, str(__size)))
        _tb.append('<text x="%r" y="%r" font-size="2.8" fill="#666" font-family="sans-serif">%s</text>' % (
            _tb_x + 103.0, _tb_y + 8.4, __import__("datetime").date.today().isoformat()))
        if not _FRAME:
            _frame = ""
            _tb = []
        _svg = ('<?xml version="1.0" encoding="UTF-8"?>\n' + '<svg xmlns="http://www.w3.org/2000/svg" width="%rmm" height="%rmm" viewBox="0 0 %r %r">'
                '<rect width="100%%" height="100%%" fill="white"/>%s%s%s%s%s%s%s%s</svg>') % (
            _SW, _SH, _SW, _SH, _frame, "".join(_views_svg), "".join(_dims_svg), "".join(_labels),
            "".join(_hsvg), "".join(_bal), "".join(_bom), "".join(_tb))
        os.makedirs(os.path.dirname(__target) or ".", exist_ok=True)
        _write_text(__target, _svg)
        __out = {"ok": True, "path": __target, "bytes": os.path.getsize(__target),
                 "sheet_mm": [_SW, _SH], "scale": round(_scale, 4), "scaleKind": _scale_kind, "clipped": _clipped, "views": _wanted, "layout": _layout,
                 "extents": {_v: [round(_views[_v]["ext"][0], 4), round(_views[_v]["ext"][1], 4)] for _v in _wanted},
                 "projection": "first" if _first else "third", "dimensions": _dim_list,
                 "directions": {v: list(_views[v]["dir"]) for v in _wanted},
                 "bom": _BROWS if _DRAW_BOM else [], "balloons": len(_bal), "holes": _holes}
    if _clipped:
        __out["warn"] = "显式比例放不下这张图纸，已按标准比例 %s 出图；要更大的比例请换大图幅" % _ratio(_scale)
