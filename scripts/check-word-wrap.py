#!/usr/bin/env python3
"""Fail if any single word in a proposal breaks across two lines, or any text spills out of its box.

Rule: "we shouldn't have a single word wrap to multiple lines ever".

Checks every given proposal URL at desktop, laptop, tablet, phone and small-phone widths, plus the
print layout at US Letter content width (what the signed PDF uses). With --stress it also swaps the
customer name and meta values for long real-world names and checks again.

A "word" is a run of non-space characters inside one text node. A deliberate <wbr> (after "/" in a
URL, between hash groups) splits the text node, so a break there is allowed by design.

Usage:
  python3 scripts/check-word-wrap.py URL [URL ...] [--stress] [--screenshots DIR]
Exit code 1 on any mid-word break or overflow.
"""
import argparse
import sys

from playwright.sync_api import sync_playwright

WIDTHS = [("desktop", 1440, "screen"), ("laptop", 1024, "screen"), ("tablet", 768, "screen"),
          ("phone", 390, "screen"), ("small-phone", 320, "screen"), ("print-letter", 718, "print")]

LONG_NAMES = [
    "Massachusetts Institute of Technology",
    "Internationalization Consultancy Group",
    "Rheinmetall Landsysteme",
    "Pharmaceuticals Incorporated",
    "Wolverhampton Wanderers",
    "Riverside Park Management",
]

PROBE = r"""
() => {
  const bad = [];
  const root = document.querySelector('.nd-page') || document.body;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    const el = node.parentElement;
    if (!el) continue;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    if (el.closest('script,style,noscript,[aria-hidden="true"],.ps-skip,.ps-marquee-group[aria-hidden]')) continue;
    const text = node.textContent;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(text))) {
      if (m[0].length < 2) continue;
      const r = document.createRange();
      r.setStart(node, m.index);
      r.setEnd(node, m.index + m[0].length);
      const rects = Array.from(r.getClientRects()).filter((x) => x.width > 0.5 && x.height > 0.5);
      if (!rects.length) continue;
      const tops = [];
      rects.forEach((x) => { if (!tops.some((t) => Math.abs(t - x.top) < x.height * 0.5)) tops.push(x.top); });
      if (tops.length > 1) bad.push({ kind: 'mid-word break', word: m[0], where: (el.className || el.tagName) + '' });
    }
  }
  // Text that does not fit its box (a word too wide, kept whole but spilling out or clipped).
  root.querySelectorAll('*').forEach((el) => {
    if (!el.clientWidth) return;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.display === 'inline') return;
    if (el.closest('.ps-marquee,.ps-logo-carousel,.ps-pre,[aria-hidden="true"]')) return;
    const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
    if (!own) return;
    if (el.scrollWidth > el.clientWidth + 1) bad.push({ kind: 'overflow', word: el.textContent.trim().slice(0, 60), where: (el.className || el.tagName) + '', px: el.scrollWidth - el.clientWidth });
  });
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) bad.push({ kind: 'page scrolls sideways', word: '', where: 'html', px: document.documentElement.scrollWidth - document.documentElement.clientWidth });
  return bad;
}
"""

STRESS = r"""
(name) => {
  const h1 = document.querySelector('.nd-h1');
  if (h1) { h1.textContent = name; }
  document.querySelectorAll('.nd-meta-v').forEach((v, i) => { if (i === 0) v.textContent = 'Bartholomew Featherstonehaugh, ' + name; });
  if (window.ndPrefit) window.ndPrefit();
  if (window.ndFit) window.ndFit();
}
"""


def check(page, label):
    page.evaluate("document.fonts.ready.then(() => true)")
    page.evaluate("() => { if (window.ndFit) window.ndFit(); }")
    return [dict(b, view=label) for b in page.evaluate(PROBE)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("urls", nargs="+")
    ap.add_argument("--stress", action="store_true")
    ap.add_argument("--screenshots")
    a = ap.parse_args()
    failures = []
    with sync_playwright() as p:
        b = p.chromium.launch()
        for url in a.urls:
            for name, width, media in WIDTHS:
                ctx = b.new_context(viewport={"width": width, "height": 1000})
                page = ctx.new_page()
                page.emulate_media(media=media)
                page.goto(url, wait_until="networkidle", timeout=60000)
                found = check(page, f"{name} {width}px")
                if a.screenshots and media == "screen":
                    page.screenshot(path=f"{a.screenshots}/{url.rstrip('/').split('/')[-1]}-{name}.png")
                if a.stress:
                    for n in LONG_NAMES:
                        page.evaluate(STRESS, n)
                        found += check(page, f"{name} {width}px, name '{n}'")
                        if a.screenshots and media == "screen" and n == LONG_NAMES[0]:
                            page.screenshot(path=f"{a.screenshots}/stress-{name}.png")
                for f in found:
                    f["url"] = url
                failures += found
                ctx.close()
        b.close()
    seen = set()
    for f in failures:
        key = (f["url"], f["view"], f["kind"], f["word"])
        if key in seen:
            continue
        seen.add(key)
        print(f"FAIL {f['kind']}: '{f['word']}' in {f['where']} at {f['view']} ({f['url']})" + (f" by {f['px']}px" if f.get('px') else ""))
    if failures:
        print(f"word-wrap check FAILED: {len(seen)} problem(s)")
        sys.exit(1)
    print(f"word-wrap check passed: {len(a.urls)} proposal(s) x {len(WIDTHS)} widths" + (f" x {len(LONG_NAMES)} long names" if a.stress else ""))


if __name__ == "__main__":
    main()
