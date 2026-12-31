(() => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  // Points in the original square illustrations, independent of their cover crop.
  const optics = [[.68,.32],[.465,.322],[.344,.357],[.26,.694],[.835,.397]];
  const archive = [[.446,.488],[.719,.556],[.408,.32],[.404,.744],[.749,.306],[.54,.49],[.435,.258]];

  for (const section of document.querySelectorAll('.spread')) {
    const art = section.querySelector('.spread-art');
    const original = art.querySelector('img');
    const points = section.classList.contains('privacy') ? archive : optics;
    const lens = document.createElement('div');
    lens.className = 'art-lens';
    lens.setAttribute('aria-hidden', 'true');
    lens.append(original.cloneNode());
    art.append(lens);
    let dismiss, frame;

    function hide() {
      clearTimeout(dismiss);
      cancelAnimationFrame(frame);
      lens.classList.remove('visible');
    }
    function show(x, y, brief) {
      clearTimeout(dismiss);
      const size = Math.min(108, art.clientWidth * .22, art.clientHeight * .39);
      const limit = (n, edge) => Math.min(edge - size - 3, Math.max(size + 3, n));
      lens.style.setProperty('--cx', limit(x, art.clientWidth) + 'px');
      lens.style.setProperty('--cy', limit(y, art.clientHeight) + 'px');
      lens.style.setProperty('--radius-glass', size + 'px');
      lens.classList.add('visible');
      if (brief) dismiss = setTimeout(hide, 1450);
    }
    function pointAt(event) {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const box = art.getBoundingClientRect();
        show(event.clientX - box.left, event.clientY - box.top, event.pointerType !== 'mouse');
      });
    }
    art.addEventListener('pointermove', e => {
      if (e.pointerType === 'mouse' && !reduced.matches) pointAt(e);
    });
    art.addEventListener('pointerdown', pointAt);
    art.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hide(); });
    art.addEventListener('pointercancel', hide);
    window.addEventListener('resize', hide);
    reduced.addEventListener('change', hide);

    section.querySelectorAll('.choices summary').forEach((summary, index) => {
      summary.addEventListener('click', () => {
        hide();
        if (reduced.matches || !points[index] || summary.parentElement.open) return;
        frame = requestAnimationFrame(() => {
          const box = art.getBoundingClientRect();
          if (box.bottom <= 0 || box.top >= innerHeight) return;
          const [px, py] = getComputedStyle(original).objectPosition.split(' ').map(n => parseFloat(n) / 100);
          const side = Math.max(box.width, box.height);
          const [x, y] = points[index];
          show(x * side + (box.width - side) * px, y * side + (box.height - side) * py, true);
        });
      });
    });
  }
})();
