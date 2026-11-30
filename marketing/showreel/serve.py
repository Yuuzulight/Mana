"""Static server for the debut pages: /marketing/showreel/* comes from this
checkout, including its own Live2D libraries (npm install and
npm run fetch-live2d-core here); everything else, i.e. the avatar model,
from the main Mana checkout. Override the main checkout with MANA_ROOT."""

import functools
import http.server
import os
import pathlib
import threading
import urllib.parse

HERE = pathlib.Path(__file__).parent
MAIN = pathlib.Path(os.environ.get("MANA_ROOT", r"D:\Mana"))
PORT = 8765
RENDERER = HERE / "node_modules" / "pixi-live2d-display" / "dist" / "cubism4.js"
PATCHED = "/marketing/showreel/debut/cubism4-patched.js"

# pixi-live2d-display 0.4.0 predates Cubism 5's per-mesh multiply/screen colours; without
# them DeepSeek-chan's nose draws as a black box and her hair shading and lace come out
# wrong. Same maths as the official Cubism WebGL shader (premultiplied alpha).
MSO = ("uniform vec4 u_mulColor;uniform vec4 u_scrColor;"
       "vec4 mso(vec4 t){t.rgb*=u_mulColor.rgb;t.rgb=t.rgb+u_scrColor.rgb*t.a-t.rgb*u_scrColor.rgb;return t;}")
SET_COLOURS = """{
        const gl = this.gl, prog = gl.getParameter(gl.CURRENT_PROGRAM), d = this.getModel()._model.drawables, k = this._curDrawable * 4;
        prog._mso = prog._mso || [gl.getUniformLocation(prog, "u_mulColor"), gl.getUniformLocation(prog, "u_scrColor")];
        gl.uniform4f(prog._mso[0], d.multiplyColors[k], d.multiplyColors[k + 1], d.multiplyColors[k + 2], 1);
        gl.uniform4f(prog._mso[1], d.screenColors[k], d.screenColors[k + 1], d.screenColors[k + 2], 0);
      }
      this.gl.drawElements(this.gl.TRIANGLES, indexCount"""


def patched_renderer():
    src = RENDERER.read_text(encoding="utf-8")
    for old, new, n in [("precision mediump float;", "precision mediump float;" + MSO, 4),
                        ("texture2D(s_texture0 , v_texCoord)", "mso(texture2D(s_texture0, v_texCoord))", 2),
                        ("texture2D(s_texture0, v_texCoord)", "mso(texture2D(s_texture0, v_texCoord))", 4),
                        ("this.drawMesh(this.getModel().getDrawableTextureIndices(drawableIndex)",
                         "this._curDrawable = drawableIndex; this.drawMesh(this.getModel().getDrawableTextureIndices(drawableIndex)", 1),
                        ("this.gl.drawElements(this.gl.TRIANGLES, indexCount", SET_COLOURS, 1)]:
        assert src.count(old) == n, f"renderer patch out of date: {old!r} x{src.count(old)}"
        src = src.replace(old, new)
    return src.encode("utf-8")


class Handler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path == PATCHED:
            body = patched_renderer()
            self.send_response(200)
            self.send_header("Content-Type", "text/javascript; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def translate_path(self, path):
        p = urllib.parse.unquote(urllib.parse.urlsplit(path).path)
        if p.startswith("/marketing/showreel/"):
            return str(HERE / p.removeprefix("/marketing/showreel/"))
        return str(MAIN / p.lstrip("/"))

    def log_message(self, *args):
        pass


def serve():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), functools.partial(Handler, directory=str(MAIN)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
