"""Builds a fictional demo workspace at /Users/Shared/Studio for landing-page screenshots."""
import os, json, time, random, subprocess, asyncio, datetime as dt
import numpy as np
from PIL import Image, ImageFilter
from playwright.async_api import async_playwright

ROOT = '/Users/Shared/Studio'
random.seed(7); np.random.seed(7)

def w(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w') as f: f.write(text)

def stamp(path, days_ago, hour=10, minute=0):
    t = dt.datetime(2026, 11, 27, hour, minute) - dt.timedelta(days=days_ago)
    ts = t.timestamp(); os.utime(path, (ts, ts))

# ---------- gradient art ----------
def blob_art(path, palette, size=(1600, 1100), n=6, seed=0):
    rng = np.random.default_rng(seed)
    W, H = size
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    base = np.array(palette[0], np.float32)
    img = np.ones((H, W, 3), np.float32) * base
    for i in range(n):
        c = np.array(palette[1 + i % (len(palette) - 1)], np.float32)
        cx, cy = rng.uniform(0, W), rng.uniform(0, H)
        r = rng.uniform(0.25, 0.6) * W
        d = np.exp(-(((xx - cx) ** 2 + (yy - cy) ** 2) / (2 * (r / 2) ** 2)))
        a = (d * rng.uniform(0.55, 0.95))[..., None]
        img = img * (1 - a) + c * a
    noise = rng.normal(0, 4, img.shape)
    img = np.clip(img + noise, 0, 255).astype(np.uint8)
    im = Image.fromarray(img).filter(ImageFilter.GaussianBlur(2))
    im.save(path, quality=90)

PALETTES = [
    [(12, 18, 40), (255, 122, 89), (255, 196, 120), (88, 86, 214), (40, 160, 200)],
    [(240, 232, 220), (214, 120, 90), (240, 190, 140), (120, 150, 130), (60, 80, 70)],
    [(8, 30, 34), (20, 160, 140), (130, 220, 190), (30, 90, 160), (230, 240, 200)],
    [(30, 12, 40), (190, 60, 160), (255, 140, 180), (90, 60, 220), (250, 210, 140)],
    [(225, 235, 245), (90, 140, 230), (160, 200, 250), (250, 170, 120), (40, 60, 120)],
    [(18, 18, 22), (220, 180, 90), (140, 110, 60), (240, 230, 200), (80, 70, 60)],
]

# ---------- html snippets rendered to images / pdfs ----------
FONT = "-apple-system, 'SF Pro Display', 'Helvetica Neue', sans-serif"

LOGOS = f"""<html><body style="margin:0;width:1600px;height:1100px;background:#0f1320;font-family:{FONT};color:#f4efe6;display:grid;grid-template-columns:repeat(3,1fr);align-items:center;justify-items:center">
<div style="text-align:center"><svg width="220" height="220" viewBox="0 0 100 100"><path d="M20 80 L20 20 L80 80 L80 20" fill="none" stroke="#ff7a59" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/></svg><div style="font-size:54px;font-weight:700;letter-spacing:-1px;margin-top:20px">northwind</div><div style="opacity:.5;font-size:22px;margin-top:8px">A — Path</div></div>
<div style="text-align:center"><svg width="220" height="220" viewBox="0 0 100 100"><circle cx="50" cy="50" r="38" fill="none" stroke="#ffc478" stroke-width="8"/><path d="M50 18 L62 50 L50 82 L38 50 Z" fill="#ffc478"/></svg><div style="font-size:54px;font-weight:300;letter-spacing:6px;margin-top:20px">NORTHWIND</div><div style="opacity:.5;font-size:22px;margin-top:8px">B — Compass</div></div>
<div style="text-align:center"><svg width="220" height="220" viewBox="0 0 100 100"><rect x="14" y="14" width="72" height="72" rx="20" fill="#5856d6"/><path d="M32 66 C 40 30, 60 30, 68 66" fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round"/></svg><div style="font-size:54px;font-weight:600;margin-top:20px">Northwind</div><div style="opacity:.5;font-size:22px;margin-top:8px">C — Arc</div></div>
</body></html>"""

SW = [('#0F1320', 'Midnight'), ('#FF7A59', 'Ember'), ('#FFC478', 'Dune'), ('#5856D6', 'Iris'), ('#28A0C8', 'Tide'), ('#F4EFE6', 'Paper')]
PALETTE_HTML = f"""<html><body style="margin:0;width:1600px;height:1100px;background:#f4efe6;font-family:{FONT};display:flex;gap:28px;padding:110px 90px;box-sizing:border-box">
{''.join(f'<div style="flex:1;display:flex;flex-direction:column"><div style="flex:1;border-radius:28px;background:{h};box-shadow:0 1px 0 rgba(0,0,0,.08)"></div><div style="font-size:34px;font-weight:600;margin-top:26px;color:#1b1b1f">{n}</div><div style="font-size:26px;color:#6b6760;margin-top:6px;font-family:Menlo,monospace">{h}</div></div>' for h, n in SW)}
</body></html>"""

GUIDE_PDF = f"""<html><head><style>
@page {{ size: 1280px 800px; margin: 0 }} body {{ margin:0; font-family:{FONT}; }}
.p {{ width:1280px; height:800px; box-sizing:border-box; padding:90px; page-break-after:always; position:relative; overflow:hidden }}
h1 {{ font-size:110px; letter-spacing:-4px; margin:0 }} h2 {{ font-size:56px; letter-spacing:-1.5px; margin:0 0 30px }} p {{ font-size:24px; line-height:1.5; max-width:820px }}
</style></head><body>
<div class="p" style="background:radial-gradient(circle at 80% 20%,#ff7a59,transparent 55%),radial-gradient(circle at 10% 90%,#5856d6,transparent 50%),#0f1320;color:#f4efe6"><div style="font-size:26px;opacity:.7">Northwind · Brand Guidelines · v3</div><h1 style="margin-top:300px">Find your<br>own north.</h1></div>
<div class="p" style="background:#f4efe6;color:#1b1b1f"><h2>Our voice</h2><p>Northwind speaks like a calm, experienced guide: clear, warm and never in a hurry. We use short sentences, plain words and active verbs. We never shout, and we never use jargon to sound clever.</p><p>Headlines are written in sentence case. Numbers are written as numerals. We say "you" and "we", never "users" or "customers".</p></div>
<div class="p" style="background:#fff;color:#1b1b1f"><h2>Colour</h2><div style="display:flex;gap:18px;margin-top:40px">{''.join(f'<div style="flex:1"><div style="height:330px;border-radius:18px;background:{h}"></div><div style="font-size:22px;font-weight:600;margin-top:14px">{n}</div><div style="font-family:Menlo;font-size:18px;color:#777">{h}</div></div>' for h, n in SW)}</div></div>
<div class="p" style="background:#0f1320;color:#f4efe6"><h2>Typography</h2><div style="font-size:150px;font-weight:700;letter-spacing:-6px">Aa</div><p style="opacity:.8">Display: SF Pro Display Bold, tight tracking. Body: SF Pro Text Regular at 17/26. Code and numbers in tables: SF Mono.</p></div>
</body></html>"""

INVOICE = f"""<html><head><style>@page {{ size: A4; margin: 0 }} body {{ margin:0; font-family:{FONT}; color:#1d1d1f }}</style></head><body><div style="padding:70px">
<div style="display:flex;justify-content:space-between"><div><div style="font-size:30px;font-weight:700">Blue Harbor Print Co.</div><div style="color:#666;margin-top:6px">14 Wharf Street, Portland, ME 04101</div></div><div style="text-align:right"><div style="font-size:40px;font-weight:300;letter-spacing:4px">INVOICE</div><div style="color:#666">INV-4471</div></div></div>
<div style="margin-top:50px;display:flex;justify-content:space-between"><div><b>Bill to</b><br>Northwind Studio<br>88 Alder Lane, Burlington, VT</div><div style="text-align:right"><b>Date</b> October 14, 2026<br><b>Due</b> November 13, 2026</div></div>
<table style="width:100%;margin-top:50px;border-collapse:collapse;font-size:16px"><tr style="background:#f2f2f4"><th align=left style="padding:12px">Item</th><th align=right style="padding:12px">Qty</th><th align=right style="padding:12px">Amount</th></tr>
<tr><td style="padding:12px">Business cards, 400gsm, two-sided</td><td align=right>500</td><td align=right>$310.00</td></tr>
<tr><td style="padding:12px">Brand guideline booklet, 24 pp, perfect bound</td><td align=right>40</td><td align=right>$720.00</td></tr>
<tr><td style="padding:12px">Letterhead, uncoated 120gsm</td><td align=right>1,000</td><td align=right>$210.00</td></tr>
<tr><td></td><td align=right style="padding:16px 12px;font-weight:700">Total</td><td align=right style="font-weight:700;font-size:20px">$1,240.00</td></tr></table>
<p style="margin-top:60px;color:#666">Thank you for your business. Payment by bank transfer within 30 days.</p></div></body></html>"""

AGREEMENT = f"""<html><head><style>@page {{ size: A4; margin: 0 }} body {{ margin:0; font-family:Georgia,serif; color:#222; font-size:15px; line-height:1.6 }}</style></head><body><div style="padding:80px">
<h1 style="font-size:26px;text-align:center">Freelance Design Services Agreement</h1>
<p>This Agreement is made on <b>September 30, 2026</b> between <b>Northwind Studio</b> ("Client") and <b>Mara Ellis</b> ("Designer").</p>
<p><b>1. Services.</b> Designer will create a new visual identity for Client, including logo, colour palette, typography and brand guidelines, as described in the attached brief.</p>
<p><b>2. Fees.</b> Client will pay Designer a fixed fee of $8,500, with 40% due on signing and 60% on delivery of final files.</p>
<p><b>3. Timeline.</b> Work begins October 6, 2026. Final files will be delivered no later than December 4, 2026.</p>
<p><b>4. Ownership.</b> On full payment, all rights in the final deliverables transfer to Client.</p>
<p style="margin-top:60px">Signed: ______________________ (Client) &nbsp;&nbsp;&nbsp; ______________________ (Designer)</p></div></body></html>"""

RECEIPT = f"""<html><body style="margin:0;width:1200px;height:1600px;background:radial-gradient(circle at 30% 30%,#8a6a4d,#4b3624);display:flex;align-items:center;justify-content:center;font-family:Menlo,monospace">
<div style="width:520px;background:#fbfaf6;padding:48px 44px;transform:rotate(-4deg);box-shadow:0 30px 60px rgba(0,0,0,.45);color:#222;font-size:22px;line-height:1.55">
<div style="text-align:center;font-size:34px;font-weight:700">CAFÉ LUMEN</div><div style="text-align:center">212 Pine St · Burlington VT</div><div style="text-align:center;margin-bottom:24px">Nov 02 2026 · 12:41</div>
<div>2 × Flat white ........ $9.00</div><div>1 × Avocado toast ..... $12.50</div><div>1 × Almond croissant .. $4.75</div><div>1 × Sparkling water ... $3.25</div>
<div style="border-top:2px dashed #999;margin:18px 0"></div><div>Subtotal ............. $29.50</div><div>Tax 9% ............... $2.66</div><div style="font-weight:700;font-size:26px">TOTAL ................ $32.16</div>
<div style="margin-top:24px;text-align:center">VISA •••• 4417 · Approved</div><div style="text-align:center;margin-top:12px">Thank you!</div></div></body></html>"""

DASH = f"""<html><body style="margin:0;width:1600px;height:1000px;background:#f6f7f9;font-family:{FONT};color:#111">
<div style="padding:40px 50px"><div style="font-size:30px;font-weight:700">northwind.studio — Website traffic</div><div style="color:#777;margin-top:6px">October 2026 · all channels</div>
<div style="display:flex;gap:24px;margin-top:34px">{''.join(f'<div style="flex:1;background:#fff;border-radius:16px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,.06)"><div style="color:#777">{a}</div><div style="font-size:42px;font-weight:700;margin-top:8px">{b}</div><div style="color:#1a9c5a">{c}</div></div>' for a,b,c in [('Visitors','48,210','+18%'),('Sign-ups','1,904','+9%'),('Bounce rate','38%','−4 pts'),('Avg. time','2m 41s','+12s')])}</div>
<div style="background:#fff;border-radius:16px;margin-top:24px;height:520px;padding:24px;box-shadow:0 1px 3px rgba(0,0,0,.06)"><svg width="100%" height="460" viewBox="0 0 1000 300" preserveAspectRatio="none"><path d="M0 250 C 80 230, 120 200, 200 210 S 330 160, 400 150 S 520 170, 600 120 S 760 90, 820 70 S 950 60, 1000 40 L1000 300 L0 300Z" fill="rgba(88,86,214,.15)"/><path d="M0 250 C 80 230, 120 200, 200 210 S 330 160, 400 150 S 520 170, 600 120 S 760 90, 820 70 S 950 60, 1000 40" fill="none" stroke="#5856d6" stroke-width="4"/></svg></div></div></body></html>"""

async def render(htmls):
    async with async_playwright() as p:
        b = await p.chromium.launch(channel="chrome", headless=True)
        for kind, html, out, vp in htmls:
            pg = await b.new_page(viewport=vp or {'width': 1600, 'height': 1100})
            await pg.set_content(html)
            await pg.wait_for_timeout(150)
            if kind == 'pdf':
                await pg.pdf(path=out, print_background=True, prefer_css_page_size=True)
            else:
                tmp = out + '.png'
                await pg.screenshot(path=tmp)
                im = Image.open(tmp).convert('RGB')
                if out.endswith('.jpg'): im.save(out, quality=88)
                else: im.save(out)
                os.remove(tmp)
            await pg.close()
        await b.close()

def main():
    nw = f'{ROOT}/Northwind Rebrand'; inbox = f'{ROOT}/Inbox'
    for d in [nw, f'{nw}/Exports', f'{nw}/Fonts', inbox]: os.makedirs(d, exist_ok=True)
    names = ['Moodboard — Coast.jpg', 'Moodboard — Dusk.jpg', 'Moodboard — Lagoon.jpg', 'Moodboard — Bloom.jpg', 'Moodboard — Sky.jpg', 'Moodboard — Brass.jpg']
    for i, (n, pal) in enumerate(zip(names, PALETTES)):
        blob_art(f'{nw}/{n}', pal, seed=i + 3)
    asyncio.run(render([
        ('img', LOGOS, f'{nw}/Logo Concepts.png', None),
        ('img', PALETTE_HTML, f'{nw}/Colour Palette.png', None),
        ('pdf', GUIDE_PDF, f'{nw}/Brand Guidelines v3.pdf', {'width': 1280, 'height': 800}),
        ('pdf', INVOICE, f'{inbox}/scan_0012.pdf', {'width': 900, 'height': 1200}),
        ('pdf', AGREEMENT, f'{inbox}/Document (3).pdf', {'width': 900, 'height': 1200}),
        ('img', RECEIPT, f'{inbox}/IMG_4821.jpg', {'width': 1200, 'height': 1600}),
        ('img', DASH, f'{inbox}/Screen Shot 2026-11-03 at 10.14.22.png', {'width': 1600, 'height': 1000}),
    ]))
    w(f'{nw}/Client Brief.md', """# Northwind rebrand — client brief

**Client:** Northwind Studio, Burlington VT
**Deadline:** December 4, 2026

## Why now
Northwind has grown from a two-person shop into a 14-person studio. The current logo was drawn in 2017 and no longer feels like them.

## What we need
- A new logo and wordmark
- A colour palette that works on screen and in print
- Brand guidelines the whole team can follow

## Feel
Calm, warm, confident. Think coastal mornings, not neon nights.
""")
    import openpyxl
    wb = openpyxl.Workbook(); ws = wb.active; ws.title = 'Timeline'
    ws.append(['Milestone', 'Owner', 'Start', 'Due', 'Status'])
    for r in [['Discovery workshop', 'Mara', '2026-10-06', '2026-10-10', 'Done'], ['Moodboards', 'Mara', '2026-10-13', '2026-10-24', 'Done'],
              ['Logo concepts', 'Mara', '2026-10-27', '2026-11-14', 'Done'], ['Guidelines draft', 'Jun', '2026-11-17', '2026-11-28', 'In progress'],
              ['Print run', 'Blue Harbor', '2026-12-01', '2026-12-04', 'Booked']]: ws.append(r)
    wb.save(f'{nw}/Launch Timeline.xlsx')
    from pptx import Presentation
    from pptx.util import Pt
    pr = Presentation()
    for title, body in [('Northwind', 'Rebrand proposal — November 2026'), ('Where we are', 'A studio that outgrew its 2017 logo'), ('Three directions', 'Path · Compass · Arc'), ('Next steps', 'Pick a direction by Nov 21')]:
        s = pr.slides.add_slide(pr.slide_layouts[1]); s.shapes.title.text = title; s.placeholders[1].text = body
    pr.save(f'{nw}/Pitch Deck.pptx')
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'gradients=s=1280x720:c0=0x0f1320:c1=0xff7a59:c2=0x5856d6:c3=0xffc478:n=4:speed=0.02:d=6',
                    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '28', f'{nw}/Teaser.mp4'], check=True)
    for n in ['Logo — Path.svg', 'Logo — Compass.svg']:
        w(f'{nw}/Exports/{n}', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="#ff7a59"/></svg>')
    w(f'{nw}/Fonts/README.txt', 'SF Pro is licensed with macOS. Do not redistribute.')
    w(f'{inbox}/untitled.txt', """kickoff w/ northwind - sept 12 2026
attendees: Mara (design), Jun (PM), Priya + Tom (Northwind)

- they want calm/warm, "coastal mornings"
- logo must work at 16px (favicon) and on a van
- budget approved: 8.5k
- next: moodboards by oct 24, Mara to send contract this week
""")
    # weather-cli project
    proj = f'{ROOT}/weather-cli'
    w(f'{proj}/README.md', "# weather-cli\n\nA tiny terminal app that shows the forecast for any city, with a 7-day chart.\n\n![screenshot](docs/screenshot.png)\n")
    w(f'{proj}/package.json', json.dumps({"name": "weather-cli", "version": "0.4.1", "type": "module", "bin": {"weather": "dist/cli.js"},
        "scripts": {"dev": "tsx src/cli.ts", "build": "tsc -p .", "test": "vitest run", "start": "node dist/cli.js"},
        "dependencies": {"commander": "^12.1.0", "chalk": "^5.3.0", "asciichart": "^1.5.25"},
        "devDependencies": {"typescript": "^5.6.0", "tsx": "^4.19.0", "vitest": "^2.1.0", "@types/node": "^22.0.0"}}, indent=2))
    w(f'{proj}/.env.example', "# Get a free key at https://openweathermap.org/api\nOPENWEATHER_API_KEY=\n")
    w(f'{proj}/tsconfig.json', json.dumps({"compilerOptions": {"target": "ES2022", "module": "NodeNext", "outDir": "dist", "strict": True}, "include": ["src"]}, indent=2))
    w(f'{proj}/src/cli.ts', """#!/usr/bin/env node
import { Command } from 'commander';
import { forecast } from './api.js';
import { render } from './render.js';

const program = new Command()
  .name('weather')
  .argument('<city>', 'city name, e.g. "Lisbon"')
  .option('-u, --units <units>', 'metric or imperial', 'metric')
  .option('--days <n>', 'days to show (1-7)', '7')
  .action(async (city, opts) => {
    const data = await forecast(city, opts.units, Number(opts.days));
    console.log(render(data, opts.units));
  });

program.parseAsync();
""")
    w(f'{proj}/src/api.ts', """const KEY = process.env.OPENWEATHER_API_KEY;

export interface Day { date: string; min: number; max: number; summary: string }

export async function forecast(city: string, units: string, days: number): Promise<Day[]> {
  if (!KEY) throw new Error('Set OPENWEATHER_API_KEY (see .env.example)');
  const geo = await fetch(`https://api.openweathermap.org/geo/1.0/direct?q=${encodeURIComponent(city)}&limit=1&appid=${KEY}`).then(r => r.json());
  if (!geo.length) throw new Error(`No city called ${city}`);
  const { lat, lon } = geo[0];
  const res = await fetch(`https://api.openweathermap.org/data/3.0/onecall?lat=${lat}&lon=${lon}&units=${units}&exclude=minutely,hourly&appid=${KEY}`).then(r => r.json());
  return res.daily.slice(0, days).map((d: any) => ({
    date: new Date(d.dt * 1000).toDateString(), min: d.temp.min, max: d.temp.max, summary: d.weather[0].description,
  }));
}
""")
    w(f'{proj}/src/render.ts', """import chalk from 'chalk';
import asciichart from 'asciichart';
import type { Day } from './api.js';

export function render(days: Day[], units: string): string {
  const unit = units === 'imperial' ? '°F' : '°C';
  const rows = days.map(d => `${chalk.bold(d.date.padEnd(16))} ${Math.round(d.min)}–${Math.round(d.max)}${unit}  ${chalk.dim(d.summary)}`);
  const chart = asciichart.plot(days.map(d => d.max), { height: 8 });
  return [...rows, '', chart].join('\\n');
}
""")
    w(f'{proj}/test/render.test.ts', """import { expect, test } from 'vitest';
import { render } from '../src/render.js';

test('renders one row per day', () => {
  const out = render([{ date: 'Mon Nov 30 2026', min: 3, max: 9, summary: 'light rain' }], 'metric');
  expect(out).toContain('3–9°C');
});
""")
    w(f'{proj}/.github/workflows/ci.yml', "name: ci\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n        with: { node-version: 22 }\n      - run: npm ci\n      - run: npm test\n")
    # notes for meaning search
    notes = f'{ROOT}/Notes'
    docs = {
        'Q3 travel expenses.md': "# Q3 travel expenses\n\nFlights to the Lisbon client workshop came to $2,140 for three people. The hotel in Alfama was $1,380 for four nights. Taxis and trains added $290. Total trip cost: $3,810, about 12% over the budget we set in June.",
        'Postmortem — Nov 9.md': "# Postmortem: Nov 9\n\nFor 47 minutes the website returned errors to every visitor. A marketing email went out to 60,000 people at once and the database ran out of connections. We raised the pool size and added a queue in front of sign-ups so a spike can't take the site down again.",
        'Customer interview — Priya.md': "# Interview: Priya (Northwind)\n\nPriya said the old logo felt 'like a law firm'. She wants something friendly that still looks established. She mentioned the team loves the sea and early mornings. Biggest worry: the rebrand confusing existing clients.",
        'Pricing experiments.md': "# Pricing experiments\n\nWe tested three prices for the starter plan: $9, $12 and $15. Conversion barely changed between $9 and $12, but dropped by a third at $15. Recommendation: move the starter plan to $12 in January.",
        'Team offsite ideas.md': "# Offsite ideas\n\nOptions for the spring offsite: a cabin in the Adirondacks, a co-working week in Montréal, or two days on Lake Champlain with a sailing lesson. Most people voted for the lake.",
        'Hiring plan 2027.md': "# Hiring plan 2027\n\nWe plan to hire a senior product designer in Q1, a second front-end engineer in Q2, and an operations lead by the summer. Salary bands are in the shared finance sheet.",
        'Onboarding checklist.md': "# Onboarding checklist\n\nDay one: laptop, accounts, and a walk around the studio. Week one: shadow a client call, ship a small fix, lunch with your buddy. Month one: own a small project end to end.",
        'Brand voice notes.md': "# Brand voice\n\nWe sound like a calm guide: clear, warm and never in a hurry. Short sentences. Plain words. No exclamation marks in headlines.",
        'Sustainability notes.md': "# Sustainability\n\nWe switched the studio to a renewable electricity tariff in March and now print only on recycled paper. Next step: measure the carbon cost of our cloud hosting.",
        'Reading list.md': "# Reading list\n\nThe Design of Everyday Things. Shape Up. Thinking in Systems. The Elements of Typographic Style. Working in Public.",
    }
    for i, (n, t) in enumerate(docs.items()):
        w(f'{notes}/{n}', t + "\n")
        stamp(f'{notes}/{n}', 2 + i * 3, 9 + i % 8)
    # timestamps
    for i, n in enumerate(sorted(os.listdir(nw))):
        stamp(f'{nw}/{n}', i, 9 + i % 9, (i * 13) % 60)
    for i, n in enumerate(sorted(os.listdir(inbox))):
        stamp(f'{inbox}/{n}', i, 11 + i, 5 * i)
    for root, dirs, files in os.walk(proj):
        for f in files: stamp(os.path.join(root, f), 4, 15)
    print('ok')

main()
