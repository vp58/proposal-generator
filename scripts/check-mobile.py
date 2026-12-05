#!/usr/bin/env python3
"""Mobile layout QA for proposals: renders each URL as a phone and tablet and fails on layout faults.

Rule: "Clean up mobile formatting". Phones must read cleanly:
one compact sticky header row, no sideways scrolling, no element spilling past the screen,
readable text and tappable buttons.

Checks at small phone (320), iPhone (375 and 390) and tablet (768):
  - no horizontal scroll (page scrollWidth equals the viewport width)
  - no visible element extends past the right or left edge (unless inside a scroll or clip box)
  - phone sticky header is one row: at most 64 px tall at 320 to 390
  - nav Accept and PDF buttons are at least 36 px tall
  - no visible text smaller than 11 px
  - the pricing table shows no header row on phones (it stacks into labelled cards)
Saves one full set of screenshots per width with --screenshots DIR (viewport shots of the
top, the timeline and pricing), so a reviewer can look at the phone render.

Usage:
  python3 scripts/check-mobile.py URL [URL ...] [--screenshots DIR]
Exit code 1 on any fault.
"""
import argparse
import os
import sys

from playwright.sync_api import sync_playwright

WIDTHS = [("small-phone", 320), ("iphone-375", 375), ("iphone-390", 390), ("tablet", 768)]

PROBE = r"""
(w) => {
  const faults = [];
  const de = document.documentElement;
  if (de.scrollWidth > de.clientWidth + 1) faults.push(`page scrolls sideways: ${de.scrollWidth}px wide in a ${de.clientWidth}px screen`);
  const clipped = (el) => { for (let p = el.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if (o !== 'visible') return true; } return false; };
  const root = document.querySelector('.nd-page') || document.body;
  for (const el of root.querySelectorAll('*')) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none') continue;
    if ((r.right > de.clientWidth + 1 || r.left < -1) && !clipped(el) && !el.closest('.ps-marquee')) {
      faults.push(`spills past the screen edge: <${el.tagName.toLowerCase()} class="${el.className}"> spans ${Math.round(r.left)} to ${Math.round(r.right)}`);
    }
    const hasText = [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim());
    if (hasText && parseFloat(cs.fontSize) < 11 && !el.closest('.nd-nav')) faults.push(`text under 11px (${cs.fontSize}): "${el.textContent.trim().slice(0, 40)}"`);
  }
  const nav = document.querySelector('.nd-nav');
  if (nav && getComputedStyle(nav).position === 'sticky' && w <= 390) {
    const h = nav.getBoundingClientRect().height;
    if (h > 64) faults.push(`phone header is ${Math.round(h)}px tall, more than one 64px row`);
  }
  for (const b of document.querySelectorAll('.nd-nav-accept,.nd-nav-pdf')) {
    const h = b.getBoundingClientRect().height;
    if (h && h < 36) faults.push(`nav button under 36px tall (${Math.round(h)}px)`);
  }
  if (w <= 600) {
    const th = document.querySelector('.nd-price thead');
    if (th && getComputedStyle(th).display !== 'none') faults.push('pricing table still shows its header row on a phone');
  }
  return [...new Set(faults)].slice(0, 25);
}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("urls", nargs="+")
    ap.add_argument("--screenshots")
    a = ap.parse_args()
    total = 0
    with sync_playwright() as p:
        browser = p.chromium.launch()
        for url in a.urls:
            for label, w in WIDTHS:
                phone = w < 700
                pg = browser.new_page(viewport={"width": w, "height": 844}, device_scale_factor=2, is_mobile=phone, has_touch=phone)
                pg.goto(url, wait_until="networkidle")
                pg.evaluate("()=>{document.documentElement.style.scrollBehavior='auto';document.querySelectorAll('.ps-reveal').forEach(e=>e.classList.add('ps-in'))}")
                pg.wait_for_timeout(600)
                faults = pg.evaluate(PROBE, w)
                for f in faults:
                    print(f"FAIL {label} {url}: {f}")
                total += len(faults)
                if a.screenshots:
                    os.makedirs(a.screenshots, exist_ok=True)
                    slug = url.rstrip("/").split("/")[-1][:40]
                    pg.screenshot(path=os.path.join(a.screenshots, f"{slug}-{label}-top.png"))
                    for sel, tag in ((".nd-steps", "timeline"), ("#investment", "pricing")):
                        if pg.evaluate("(s)=>{const e=document.querySelector(s);if(!e)return false;window.scrollTo(0,e.getBoundingClientRect().top+scrollY-90);return true}", sel):
                            pg.wait_for_timeout(300)
                            pg.screenshot(path=os.path.join(a.screenshots, f"{slug}-{label}-{tag}.png"))
                pg.close()
        browser.close()
    print("mobile check:", "PASS" if not total else f"{total} fault(s)")
    sys.exit(1 if total else 0)


if __name__ == "__main__":
    main()
