/**
 * Framed previews (Quick Look's HTML for Office files, HTML pages shown as a
 * website) are separate documents: a trackpad pinch or ⌘+ over them never
 * reaches the preview, so zoom stopped at the frame's edge. Each such
 * document gets a tiny script that hands those gestures to the preview via
 * postMessage, and a <base> so its relative links, images and stylesheets
 * still resolve from the file's own folder.
 *
 * The frames stay sandboxed without same-origin: the script can only post
 * messages, never reach the app.
 */

/** What the forwarder posts: `{ __pz: kind, v }`. */
export type PinchMessage =
  | { __pz: 'start' }
  | { __pz: 'change'; v: number }
  | { __pz: 'end' }
  | { __pz: 'wheel'; v: number }
  | { __pz: 'key'; v: string };

export const PINCH_FORWARDER = `<script>(function(){
var post=function(k,v){try{parent.postMessage({__pz:k,v:v},'*')}catch(e){}};
var o={passive:false,capture:true};
document.addEventListener('gesturestart',function(e){e.preventDefault();post('start')},o);
document.addEventListener('gesturechange',function(e){e.preventDefault();post('change',e.scale)},o);
document.addEventListener('gestureend',function(e){e.preventDefault();post('end')},o);
document.addEventListener('wheel',function(e){if(e.ctrlKey){e.preventDefault();post('wheel',e.deltaY)}},o);
document.addEventListener('keydown',function(e){if(e.metaKey&&!e.ctrlKey&&!e.altKey&&/^[=+\\-_0]$/.test(e.key)){e.preventDefault();post('key',e.key)}},true);
})();</script>`;

const escAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

/** `html` with <base href> and the pinch forwarder at the top of its <head>. */
export function framedDocument(html: string, baseHref: string | null): string {
  const inject = (baseHref ? `<base href="${escAttr(baseHref)}">` : '') + PINCH_FORWARDER;
  const head = html.match(/<head(\s[^>]*)?>/i);
  if (head) {
    const at = head.index! + head[0].length;
    return html.slice(0, at) + inject + html.slice(at);
  }
  const root = html.match(/<html(\s[^>]*)?>/i);
  if (root) {
    const at = root.index! + root[0].length;
    return html.slice(0, at) + `<head>${inject}</head>` + html.slice(at);
  }
  return inject + html;
}

/** The pinch messages the preview listens for (anything else is ignored). */
export function isPinchMessage(d: unknown): d is PinchMessage {
  return Boolean(d) && typeof d === 'object' && typeof (d as { __pz?: unknown }).__pz === 'string';
}
