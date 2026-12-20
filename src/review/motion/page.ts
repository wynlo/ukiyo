/** The page around the Motion window. The review page shows it in a frame. */
export const MOTION_PAGE = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>ukiyo motion</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; height: 100vh; display: grid; grid-template-columns: minmax(0, 1fr) 260px; font: 13px/1.4 system-ui, sans-serif; color: #4A3328; }
  #stage { min-width: 0; min-height: 0; overflow: hidden; display: flex; align-items: center; justify-content: center; }
  #panel { background: #fff8ea; border-left: 1px solid #d9c9a8; padding: 12px; overflow: auto; }
  h4 { margin: 14px 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: .06em; color: #8b7a63; }
  h4:first-child { margin-top: 0; }
  button { border: 1px solid #4A3328; background: #fff; color: inherit; border-radius: 7px; padding: 3px 10px; margin: 0 4px 4px 0; cursor: pointer; font: inherit; }
  button.on { background: #4A3328; color: #fff; }
  button:disabled { opacity: .4; cursor: default; }
  select { font: inherit; }
  #time { width: 100%; }
  #joints label { display: grid; grid-template-columns: 80px minmax(0, 1fr) 36px; gap: 6px; align-items: center; margin: 4px 0; overflow-wrap: anywhere; }
  #joints input { width: 100%; }
  #message:empty { display: none; }
  #message { color: #C9786B; margin: 0 0 8px; }
</style>
<div id="stage"></div>
<form id="panel" onsubmit="return false">
  <p id="message"></p>
  <h4>Source</h4>
  <button type="button" id="from-final">Finals</button><button type="button" id="from-atlas">Packed atlas</button>
  <h4>Clip</h4>
  <div id="clips"></div>
  <h4>Time</h4>
  <input type="range" id="time" min="0" max="0" step="1" value="0" aria-label="Time">
  <button type="button" id="play">Pause</button>
  <select id="speed" aria-label="Speed"><option value="0.25">0.25x</option><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="2">2x</option></select>
  <span id="clock"></span>
  <h4>Joints</h4>
  <label><input type="checkbox" id="dots"> Show joints</label>
  <div id="joints"></div>
</form>
<script src="/app/phaser.js"></script>
<script type="module" src="/app/review/motion/player.js"></script>
`;
