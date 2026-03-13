/**
 * Offscreen document — auto-plays notification sound on load.
 * Created fresh each time by the background service worker.
 * Extension pages are exempt from Chrome's autoplay policy.
 */
const player = document.getElementById('player');

window.addEventListener('load', () => {
  player.volume = 0.6;
  player.play().catch(() => {});
});
