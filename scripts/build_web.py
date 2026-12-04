"""Write dist/index.html: the web app with data inlined, deployable anywhere (Netlify, GitHub Pages)."""
from pathlib import Path

root = Path(__file__).resolve().parents[1]
html = (root / "web" / "index.html").read_text()
data = (root / "web" / "data.json").read_text().replace("</", "<\\/")
out = html.replace("<script>\n{", f"<script>window.BB_DATA={data};</script>\n<script>\n{{", 1)
(root / "dist").mkdir(exist_ok=True)
(root / "dist" / "index.html").write_text(out)
print("dist/index.html", len(out) // 1024, "KB")
