"""Read the text out of the technical plan and the rules PDFs.

Two cards (K2-7 and K3-6) recorded that pages of `playpot-technical-plan-v0.4.pdf` were "an image with
no text layer" and worked around them. That was wrong: every page carries real text, encoded as
ASCII85 + Flate with CID-subset fonts, so nothing but a decoder was missing. This is the decoder, kept
in the repository so the claim "the source says X" can always be checked against the source.

    python3 play402_FE/verification/read-technical-plan.py playpot-technical-plan-v0.4.pdf 23 23

Prints one block per page. With no page range it prints the whole document. Pure standard library —
no poppler, no OCR, nothing to install.
"""

import re, zlib, base64, sys

def load(path):
    data = open(path, "rb").read()
    blocks = sorted([(int(m.group(1)), m.start()) for m in re.finditer(rb"(\d+)\s+0\s+obj", data)], key=lambda x: x[1])
    bodies = {}
    for k, (num, start) in enumerate(blocks):
        end = blocks[k+1][1] if k+1 < len(blocks) else len(data)
        bodies[num] = data[start:end]
    return data, bodies

def stream(blk):
    si = blk.find(b"stream")
    if si < 0: return None, None
    dic = blk[:si]
    body = blk[si+6:].lstrip(b"\r\n")
    body = body[:body.find(b"endstream")]
    try:
        if b"ASCII85Decode" in dic:
            d = base64.a85decode(body, adobe=True)
            if b"FlateDecode" in dic: d = zlib.decompress(d)
        elif b"FlateDecode" in dic:
            d = zlib.decompress(body)
        else:
            d = body
    except Exception:
        return dic, None
    return dic, d

def parse_cmap(text):
    m = {}
    for blk in re.findall(rb"beginbfchar(.*?)endbfchar", text, re.S):
        for src, dst in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", blk):
            try: m[int(src, 16)] = bytes.fromhex(dst.decode()).decode("utf-16-be", "replace")
            except Exception: pass
    for blk in re.findall(rb"beginbfrange(.*?)endbfrange", text, re.S):
        for lo, hi, dst in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", blk):
            lo, hi = int(lo, 16), int(hi, 16)
            base = int(dst, 16)
            for i in range(lo, hi + 1):
                try: m[i] = chr(base + (i - lo))
                except Exception: pass
    return m

def unescape(s):
    out = bytearray(); i = 0
    esc = {0x6e:10, 0x72:13, 0x74:9, 0x62:8, 0x66:12, 0x28:40, 0x29:41, 0x5c:92}
    while i < len(s):
        c = s[i]
        if c == 0x5c and i + 1 < len(s):
            n = s[i+1]
            if n in esc: out.append(esc[n]); i += 2; continue
            if 0x30 <= n <= 0x37:
                j = i + 1; o = b""
                while j < len(s) and len(o) < 3 and 0x30 <= s[j] <= 0x37:
                    o += bytes([s[j]]); j += 1
                out.append(int(o, 8) & 0xFF); i = j; continue
            i += 2; continue
        out.append(c); i += 1
    return bytes(out)

def extract(path):
    data, bodies = load(path)
    cmaps = {}
    for num, blk in bodies.items():
        # The object dictionary is plain but the CMap body is compressed, so this has to decode first.
        _, d = stream(blk)
        if d and b"beginbfchar" in d: cmaps[num] = parse_cmap(d)
    # font object -> cmap
    font_cmap = {}
    for num, blk in bodies.items():
        if b"/Type" in blk and b"/Font" in blk:
            m = re.search(rb"/ToUnicode\s+(\d+)\s+0\s+R", blk)
            if m and int(m.group(1)) in cmaps: font_cmap[num] = cmaps[int(m.group(1))]
    NAME = rb"/(F[\w+]*\d)\s+(\d+)\s+0\s+R"

    def fonts_from(blk):
        return dict((n.decode(), int(o)) for n, o in re.findall(NAME, blk))

    pages = []
    for num, blk in bodies.items():
        if b"/Type" in blk and re.search(rb"/Type\s*/Page[^s]", blk):
            cont = re.search(rb"/Contents\s+(\d+)\s+0\s+R", blk)
            res = fonts_from(blk)
            fm = re.search(rb"/Font\s+(\d+)\s+0\s+R", blk)
            if fm and int(fm.group(1)) in bodies: res.update(fonts_from(bodies[int(fm.group(1))]))
            rm = re.search(rb"/Resources\s+(\d+)\s+0\s+R", blk)
            if rm and int(rm.group(1)) in bodies:
                sub = bodies[int(rm.group(1))]
                res.update(fonts_from(sub))
                fm2 = re.search(rb"/Font\s+(\d+)\s+0\s+R", sub)
                if fm2 and int(fm2.group(1)) in bodies: res.update(fonts_from(bodies[int(fm2.group(1))]))
            if cont: pages.append((num, int(cont.group(1)), res))
    pages.sort(key=lambda p: p[1])
    out = []
    for pnum, cnum, res in pages:
        _, d = stream(bodies.get(cnum, b""))
        if not d: out.append(""); continue
        lines = []
        font = None
        pat = rb"/(F[\w+]*\d)\s+[\d.]+\s+Tf|\(((?:[^()\\]|\\.)*)\)\s*Tj|\[((?:[^\[\]\\]|\\.)*)\]\s*TJ"
        for m in re.finditer(pat, d):
            if m.group(1):
                font = font_cmap.get(res.get(m.group(1).decode(), -1))
                continue
            if m.group(2) is not None:
                chunks = [m.group(2)]
            else:
                chunks = re.findall(rb"\(((?:[^()\\]|\\.)*)\)", m.group(3))
            text = ""
            for c in chunks:
                raw = unescape(c)
                text += "".join(font.get(b, "") for b in raw) if font else raw.decode("utf-8", "replace")
            lines.append(text)
        out.append("\n".join(lines))
    return out

if __name__ == "__main__":
    pages = extract(sys.argv[1])
    lo = int(sys.argv[2]) if len(sys.argv) > 2 else 1
    hi = int(sys.argv[3]) if len(sys.argv) > 3 else len(pages)
    for i in range(lo - 1, min(hi, len(pages))):
        print(f"\n========== PAGE {i+1} / {len(pages)} ==========")
        print(pages[i])
