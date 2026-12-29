const tape = document.querySelector<HTMLElement>('.tape');
const toggle = tape?.querySelector('button');
if (toggle && tape) {
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    const paused = tape.toggleAttribute('data-paused');
    toggle.setAttribute('aria-label', (paused ? 'Play' : 'Pause') + ' scrolling banner');
  });
}

const poster = document.querySelector<HTMLElement>('.concert');
const motion = matchMedia('(prefers-reduced-motion: no-preference)');
if (poster) {
  let frame = 0,
    x = 0,
    y = 0,
    toX = 0,
    toY = 0;
  function animate() {
    frame = 0;
    if (!motion.matches || !poster) return;
    x += (toX - x) * 0.16;
    y += (toY - y) * 0.16;
    poster.style.setProperty('--dx', x.toFixed(2) + 'px');
    poster.style.setProperty('--dy', y.toFixed(2) + 'px');
    poster.style.setProperty('--spin', (window.scrollY * 0.32 + x).toFixed(1) + 'deg');
    if (Math.abs(x - toX) + Math.abs(y - toY) > 0.1) queue();
  }
  function queue() {
    if (!frame && motion.matches) frame = requestAnimationFrame(animate);
  }
  poster.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' || !motion.matches) return;
    toX = (e.clientX / innerWidth - 0.5) * 32;
    toY = (e.clientY / innerHeight - 0.5) * 26;
    queue();
  });
  poster.addEventListener('pointerleave', () => {
    toX = toY = 0;
    queue();
  });
  window.addEventListener(
    'scroll',
    () => {
      if (window.scrollY < innerHeight * 1.5) queue();
    },
    { passive: true },
  );
}
