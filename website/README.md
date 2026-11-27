# Landing page

`index.html` is a self-contained static page: inline CSS and JS, no build step, with images in `assets/`. You can host it on any static host (Netlify, Cloudflare Pages, GitHub Pages and so on).

## Fix before launch
- **Name and logo.** "Files" and the folder mark are placeholders. Replace every "Files" and the two inline `<svg class="mark">` icons. The app's current icon is Tauri's default logo, so don't use it.
- **Download links.** Every `href="#download"` should point to the signed, notarized `.dmg`, and "Start 14-day free trial" should go to the checkout.
- **Prices.** $19 launch / $29, 3 Macs and 1.x updates are the proposed plan, not a decision yet.
- **ChatGPT wording.** Until OpenAI approves the app for paid use (interest form), drop the "Your ChatGPT plan" mentions or mark them "coming soon". OpenAI's terms also require ChatGPT plan usage to stay available on the free tier, which the pricing note says.
- **Terms and Contact links** are `#` for now.

## Retaking the screenshots
The screenshots show the real app running a fictional demo workspace, so no personal files appear. You need `npm run dev:browser` running and the Python env with Playwright.

1. `python screenshots/make_demo.py` builds `/Users/Shared/Studio` (Northwind Rebrand, Inbox, Notes, weather-cli).
2. `python screenshots/shot.py out.png <dir> "<steps>" [wait] [w] [h] dark ".tool-modal"` opens the app in headless Chrome at 2x. Steps are separated by `\n;;\n`. Each one is JavaScript, or one of `WAIT ms`, `WAITFOR js`, `CLICK sel`, `RCLICK sel`, `RCLICKAT x,y`, `HOVER sel`, `TYPE sel => text`, `SHOT file` or `CLIPSHOT sel => file`. The AI shots pick Claude Code.
3. `python screenshots/process.py` adds traffic lights to window shots, rounds the dialog corners, and writes WebP files into `assets/`. Check the source file names at the bottom of the script.

Delete `/Users/Shared/Studio` when you're done.
