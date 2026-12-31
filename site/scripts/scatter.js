// Snapshot the live brass mechanism and glass in the same frame. The 128px
// headroom includes the rings above the 1536 × 1024 plate.
function capture(machine, redrawGlass, columns) {
  const plate = document.createElement('canvas');
  plate.width = 1536;
  plate.height = 1152;
  const ink = plate.getContext('2d');
  ink.filter = 'saturate(.79) contrast(1.09)';
  ink.drawImage(machine.querySelector('img'), 0, 128);
  ink.filter = 'none';
  ink.drawImage(machine.querySelector('.mechanics'), 0, 128);
  redrawGlass();
  const size = plate.width * .34;
  ink.drawImage(machine.querySelector('.orb'), plate.width * .4905 - size / 2,
    128 + 1024 * .076 - size / 2, size, size);

  const grid = document.createElement('canvas');
  grid.width = columns;
  grid.height = columns * .75;
  const sample = grid.getContext('2d', { willReadFrequently: true });
  sample.imageSmoothingQuality = 'high';
  sample.drawImage(plate, 0, 0, columns, grid.height);
  const mask = sample.getImageData(0, 0, columns, grid.height);
  const fronts = new Float32Array(columns * grid.height);
  const pixels = [];
  // A fixed seed keeps every particle on the same trajectory when scrubbing back.
  let seed = 4321;
  const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296);
  for (let i = 0; i < mask.data.length; i += 4) {
    const alpha = mask.data[i + 3];
    const x = (i / 4 % columns + .5) / columns;
    const y = (Math.floor(i / 4 / columns) + .5) / grid.height;
    const side = x + .16 * (random() - .5) < .49 ? -1 : 1;
    // An uneven wave travels from the front corner of the base up to the lens.
    const front = .53 * (1 - y) + .043 * Math.sin(11 * x + 4 * y) + .033 * Math.sin(18 * x - y);
    const start = Math.max(.004, front + .058 * random() + .009 * Math.sin(78 * x));
    // Retain fine outlines even when a thin brass ring misses a sample center.
    fronts[i / 4] = start;
    if (alpha < 5) continue;
    pixels.push({
      x, y, start, life: Math.min(.31 + .17 * random(), .999 - start),
      color: 'rgb(' + mask.data[i] + ',' + mask.data[i + 1] + ',' + mask.data[i + 2] + ')',
      alpha: alpha / 255, vx: side * (.19 + .53 * random()),
      vy: (.15 + .62 * random()) * (.42 + y), curl: random() - .5,
      depth: .42 + 1.35 * random(), light: random()
    });
  }
  return { plate, grid, sample, mask, fronts, pixels };
}

function createField(frame, machine, redrawGlass) {
  const canvas = document.createElement('canvas');
  canvas.className = 'pixel-flight';
  canvas.setAttribute('aria-hidden', 'true');
  const ctx = canvas.getContext('2d');
  const box = frame.getBoundingClientRect();
  const rect = machine.getBoundingClientRect();
  const scale = Math.min(devicePixelRatio, 2, Math.sqrt(2800000 / (box.width * box.height)));
  canvas.width = Math.round(box.width * scale);
  canvas.height = Math.round(box.height * scale);
  const left = Math.round((rect.left - box.left) * scale);
  const top = Math.round((rect.top - box.top - rect.width / 12) * scale);
  const w = Math.round(rect.width * scale);
  const h = Math.round(w * .75);
  const { plate, grid, sample, mask, fronts, pixels } = capture(machine, redrawGlass, rect.width < 540 ? 96 : 128);
  const pitch = w / grid.width;
  frame.append(canvas);

  function draw(progress) {
    // Keep untouched parts at full resolution. Only the breaking edge turns
    // into a mosaic before the individual squares lift away from it.
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(plate, left, top, w, h);
    for (let i = 0; i < fronts.length; i++) mask.data[4*i+3] = progress < fronts[i] ? 255 : 0;
    sample.putImageData(mask, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(grid, left, top, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.globalCompositeOperation = 'source-over';

    for (const cell of pixels) {
      const t = (progress - cell.start) / cell.life;
      if (t < 0 || t >= 1) continue;
      const f = Math.max(0, (t - .105) / .895);
      const flight = f * f * (2 - f);
      const arc = Math.sin(f * Math.PI);
      const x = left + w * cell.x + canvas.width * cell.vx * flight + w * cell.curl * .12 * arc;
      const y = top + h * (cell.y - cell.vy * flight + cell.curl * .34 * arc + .12 * flight * flight);
      const side = pitch * ((1 - f) * (1 + f * (cell.depth - 1)) + .04);
      const opacity = cell.alpha * (1 - flight * flight);
      ctx.globalAlpha = opacity;
      ctx.fillStyle = cell.color;
      ctx.fillRect(Math.round(x - side / 2), Math.round(y - side / 2), Math.ceil(side), Math.ceil(side));
      // Warm highlights catch the wave, then break into fine flecks.
      if (cell.light > .74) {
        ctx.fillStyle = cell.light > .94 ? '#fff1b8' : '#ffb765';
        ctx.globalAlpha = opacity * arc;
        ctx.fillRect(x, y, side * .72, side * .72);
        ctx.fillRect(x - cell.vx * arc * pitch * 4, y + cell.vy * arc * pitch * 3, side * .33, side * .33);
      }
    }
    ctx.globalAlpha = 1;
  }
  return { draw, remove: () => canvas.remove() };
}

export function setupProjection(hero, machine, redrawGlass, syncAnimation) {
  if (!window.gsap || !window.ScrollTrigger) return;
  const frame = hero.querySelector('.hero-frame');
  const plate = machine.querySelector('img');
  const stage = machine.parentElement;
  const mm = gsap.matchMedia();
  mm.add({
    desktop: '(min-width: 1024px)',
    animate: '(min-height: 560px) and (prefers-reduced-motion: no-preference)'
  }, ({ conditions: { desktop, animate } }) => {
    if (!animate) return;
    hero.classList.add('tracking');
    const state = { progress: 0 };
    let field;
    const resetField = () => {
      field?.remove();
      field = null;
    };
    function render() {
      const progress = state.progress;
      const active = progress > 0 && plate.naturalWidth > 0;
      if (active && progress < 1) {
        field ??= createField(frame, machine, redrawGlass);
        field.draw(progress);
      } else {
        resetField();
      }
      if (hero.classList.contains('in-pieces') !== active) {
        hero.classList.toggle('in-pieces', active);
        syncAnimation();
      }
    }
    // Fit the whole projector including the rings, the caption and the bottom margin.
    function measure() {
      const target = Math.min(frame.clientWidth * (desktop ? .86 : .94), (frame.clientHeight - 78) / (1.12 * 2/3));
      const lift = desktop ? 0 : (frame.clientHeight - stage.clientHeight) / 2 - stage.offsetTop;
      machine.style.setProperty('--shift', (desktop ? -frame.clientWidth * .26 : 0) + 'px');
      machine.style.setProperty('--lift', lift + 'px');
      machine.style.setProperty('--magnify', target / parseFloat(getComputedStyle(machine).width) - 1);
    }
    measure();
    const timeline = gsap.timeline({
      scrollTrigger: {
        // The hero starts at page zero. During a refresh with smooth scrolling,
        // a viewport-relative measurement can still contain the old scroll offset.
        trigger: hero, start: 0, end: () => hero.offsetHeight - frame.parentElement.offsetHeight,
        scrub: .26,
        onRefresh: () => { measure(); resetField(); render(); }
      }
    });
    timeline
      .fromTo('.hero-copy', { '--copy-scale': 1, opacity: 1 },
        { '--copy-scale': 1.045, opacity: 0, duration: .18, ease: 'power1.inOut' }, 0)
      .fromTo(machine, { '--approach': 0 },
        { '--approach': 1, duration: .335, ease: 'power1.inOut' }, 0)
      .fromTo('.explore-label', {autoAlpha: 1}, {autoAlpha: 0, duration: .075}, .414)
      .fromTo(machine, {'--flash': 0}, {'--flash': 1, duration: .065, ease: 'power2.in'}, .40)
      .to(machine, {'--flash': 0, duration: .035}, .465)
      .fromTo(state, {progress: 0}, {progress: 1, duration: .5, ease: 'none', onUpdate: render}, .5);

    if (!plate.complete) plate.addEventListener('load', render, {once: true});
    return () => {
      plate.removeEventListener('load', render);
      resetField();
      for (const property of ['--shift', '--lift', '--magnify']) machine.style.removeProperty(property);
      hero.classList.remove('tracking', 'in-pieces');
      syncAnimation();
    };
  });
  ScrollTrigger.refresh();
}
