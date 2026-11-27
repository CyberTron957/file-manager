"""Usage: shot.py out.png dir [js] [wait_ms] [w] [h] [scheme] [clip_selector]"""
import sys, asyncio, urllib.parse
from playwright.async_api import async_playwright
out, d = sys.argv[1], sys.argv[2]
js = sys.argv[3] if len(sys.argv) > 3 else ''
wait = int(sys.argv[4]) if len(sys.argv) > 4 else 1500
W = int(sys.argv[5]) if len(sys.argv) > 5 else 1280
H = int(sys.argv[6]) if len(sys.argv) > 6 else 800
scheme = sys.argv[7] if len(sys.argv) > 7 else 'dark'
clip = sys.argv[8] if len(sys.argv) > 8 else ''
async def main():
    async with async_playwright() as p:
        b = await p.chromium.launch(channel="chrome", headless=True)
        ctx = await b.new_context(viewport={'width': W, 'height': H}, device_scale_factor=2, color_scheme=scheme)
        await ctx.add_init_script("try{localStorage.setItem('fm.ai.agent','claude')}catch(e){}")
        pg = await ctx.new_page()
        pg.on('console', lambda m: print('console:', m.type, m.text[:300]) if m.type in ('error','warning') else None)
        await pg.goto('http://localhost:1420/?dir=' + urllib.parse.quote(d))
        await pg.wait_for_function('window.__appStore && window.__appStore.getState().entries && window.__appStore.getState().entries.length > 0', timeout=15000)
        await pg.wait_for_timeout(800)
        if js:
            for part in js.split('\n;;\n'):
                if part.startswith('WAIT '):
                    await pg.wait_for_timeout(int(part[5:])); continue
                if part.startswith('WAITFOR '):
                    await pg.wait_for_function(part[8:], timeout=240000); continue
                if part.startswith('SHOT '):
                    await pg.screenshot(path=part[5:]); continue
                if part.startswith('CLIPSHOT '):
                    sel, fn = part[9:].split(' => ', 1); el = await pg.query_selector(sel); await el.screenshot(path=fn); continue
                if part.startswith('CLICK '):
                    await pg.click(part[6:]); continue
                if part.startswith('RCLICKAT '):
                    x, y = map(float, part[9:].split(',')); await pg.mouse.click(x, y, button='right'); continue
                if part.startswith('RCLICK '):
                    await pg.click(part[7:], button='right'); continue
                if part.startswith('HOVER '):
                    await pg.hover(part[6:]); continue
                if part.startswith('TYPE '):
                    sel, txt = part[5:].split(' => ', 1); await pg.fill(sel, txt); continue
                if part.startswith('PRESS '):
                    await pg.keyboard.press(part[6:]); continue
                r = await pg.evaluate(part)
                if r is not None: print('eval:', str(r)[:2000])
        await pg.wait_for_timeout(wait)
        await pg.screenshot(path=out)
        if clip:
            el = await pg.query_selector(clip)
            await el.screenshot(path=out.replace('.png', '-clip.png'))
        await b.close()
asyncio.run(main())
