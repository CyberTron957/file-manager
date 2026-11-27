# Landing page

`index.html` is a self-contained static page: inline CSS and JS, no build step, with images and the font in `assets/`. You can host it on any static host (Netlify, Cloudflare Pages, GitHub Pages and so on). It makes no third-party requests.

## Look
Minimal and editorial, following the `minimalist-ui` skill (Leonxlnx/taste-skill-classics):
- warm off-white page (`#FBFBFA`), near-black text, 1px `#EAEAEA` hairlines
- no gradients, glows or icon-card grids
- the only colour is the pale yellow "Launch price" tag
- headings in Newsreader (SIL Open Font License, self-hosted in `assets/fonts/`), body text in the system font, labels in the system monospace

Screenshots are taken in the app's light theme to match the page.

## Fix before launch
- **Name and logo.** "Files" and the folder mark are placeholders. Replace every "Files" and the two inline `<svg class="mark">` icons. The app's current icon is Tauri's default logo, so don't use it.
- **Download links.** Every `href="#download"` should point to the signed, notarized `.dmg`, and "Start 14-day free trial" should go to the checkout.
- **Prices.** $19 launch / $29, 3 Macs and 1.x updates are the proposed plan, not a decision yet.
- **ChatGPT wording.** Until OpenAI approves the app for paid use (interest form), drop the "Your ChatGPT plan" mentions or mark them "coming soon". OpenAI's terms also require ChatGPT plan usage to stay available on the free tier, which the pricing note says.
- **Terms and Contact links** are `#` for now.

## Retaking the screenshots
The screenshots show the real app running a fictional demo workspace, so no personal files appear. You need `npm run dev:browser` running and the Python env with Playwright.

1. `python screenshots/make_demo.py` builds `/Users/Shared/Studio` (Northwind Rebrand, Inbox, Notes, weather-cli).
2. `python screenshots/shot.py out.png <dir> "<steps>" [wait] [w] [h] light ".tool-modal"` opens the app in headless Chrome at 2x. Steps are separated by `\n;;\n`. Each one is JavaScript, or one of `WAIT ms`, `WAITFOR js`, `CLICK sel`, `RCLICK sel`, `RCLICKAT x,y`, `HOVER sel`, `TYPE sel => text`, `SHOT file` or `CLIPSHOT sel => file`. The AI shots pick Claude Code. Use `light`, so the shots match the page.
   - Captures: `hero.png` (Northwind Rebrand, icon view, 1240×700), `rename-clip.png` (Inbox, Smart, Date First), `search-clip.png` (Notes, by meaning, "why was the website down"), `ask-clip.png` (Inbox, "List any deadlines or due dates") and `rules-clip.png` (Inbox, Receipts rule, "Try on Files Already Here").
   - In Folder Rules, click ChatGPT and then Claude Code. The chip can show Claude Code while the saved agent is still `chatgpt`.
3. Run `python process.py` from the folder with the captures. It adds grey traffic lights to the window shot, rounds the dialog corners, and writes WebP files into `assets/`.

Afterwards, clear the test rule (`rules_set` with empty `rules`) and delete the demo folder's search index from `~/Library/Caches/com.pradhyun.files/semantic/`.

Delete `/Users/Shared/Studio` when you're done.
